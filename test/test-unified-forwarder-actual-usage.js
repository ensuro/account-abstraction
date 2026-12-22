import { getAddress } from "@ensuro/utils/js/utils";
import { expect } from "chai";
import { id } from "ethers";

import { packUserOp, packedUserOpAsArray, signUserOp, fillUserOpDefaults } from "../js/userOp.js";
import { loadFixtureLocal, TestUserOp } from "./utils.js";

const OPS = 5;
const ITEMS_PER_OP = 28;
const BLOB_BYTES = 256;

const CALL_GAS_LIMIT = 16_000_000n;
const BUNDLE_GAS_CAP = 16_000_000n;
const KNOWN_PER_OP_GAS = 3_000_000n;
const SIMULATION_GAS_LIMIT = KNOWN_PER_OP_GAS * BigInt(OPS);
const GAS_MULTIPLIER_NUM = 120n;
const GAS_MULTIPLIER_DEN = 100n;

const TAG = id("executeUserOp((address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes),bytes32)").slice(0, 10);

function buildCallData(ethers, signer, target, value, data) {
  return ethers.concat([
    TAG,
    ethers.AbiCoder.defaultAbiCoder().encode(["address", "address", "uint256", "bytes"], [signer, target, value, data]),
  ]);
}

async function setup(connection) {
  const { ethers } = connection;
  const [deployer, signer1, signer2, anon, beneficiary, admin] = await ethers.getSigners();

  const am = await (await ethers.getContractFactory("MockAccessManager")).connect(admin).deploy(admin.address);
  const UnifiedForwarderAccount = await ethers.getContractFactory("UnifiedForwarderAccount");
  const startNonce = await deployer.getNonce();
  const predictedWorkload = ethers.getCreateAddress({ from: deployer.address, nonce: startNonce + 1 });

  const account = await UnifiedForwarderAccount.deploy(getAddress(am), predictedWorkload, [
    getAddress(signer1),
    getAddress(signer2),
  ]);
  const workload = await (await ethers.getContractFactory("MockWorkload")).deploy(getAddress(account));
  const pimlico = await (await ethers.getContractFactory("PimlicoSimulations")).deploy();
  const { chainId } = await ethers.provider.getNetwork();

  return { account, workload, pimlico, signer1, signer2, anon, beneficiary, admin, ethers, chainId };
}

async function buildOp(ethers, account, workload, signer, signerField, nonce, items, chainId) {
  const storeData = workload.interface.encodeFunctionData("store", [items]);
  const callData = buildCallData(ethers, getAddress(signerField ?? signer.address), getAddress(workload), 0, storeData);
  const op = await signUserOp(
    fillUserOpDefaults(
      {
        sender: getAddress(account),
        nonce,
        callData,
        callGasLimit: CALL_GAS_LIMIT,
        verificationGasLimit: 0n,
        preVerificationGas: 0n,
        maxFeePerGas: 0n,
        maxPriorityFeePerGas: 0n,
      },
      TestUserOp
    ),
    signer,
    getAddress(account),
    chainId
  );
  const packed = packUserOp(op);
  return { packedArray: packedUserOpAsArray(packed, true), packed };
}

async function simulate(ethers, pimlico, account, beneficiary, packedOps) {
  const data = pimlico.interface.encodeFunctionData("filterOps07", [
    packedOps,
    getAddress(beneficiary),
    getAddress(account),
  ]);
  const returnData = await ethers.provider.send("eth_call", [
    { to: getAddress(pimlico), data, gas: ethers.toQuantity(SIMULATION_GAS_LIMIT) },
    "latest",
  ]);
  const [result] = pimlico.interface.decodeFunctionResult("filterOps07", returnData);
  return result;
}

function bundleGasLimit(simulatedGasUsed) {
  const scaled = (simulatedGasUsed * GAS_MULTIPLIER_NUM + GAS_MULTIPLIER_DEN - 1n) / GAS_MULTIPLIER_DEN;
  return scaled > BUNDLE_GAS_CAP ? BUNDLE_GAS_CAP : scaled;
}

describe("UnifiedForwarderAccount actual usage", function () {
  it("simulates via PimlicoSimulations and executes a 16M-callGasLimit bundle", async () => {
    const { account, workload, pimlico, signer1, signer2, anon, beneficiary, ethers, chainId } =
      await loadFixtureLocal(setup);

    let seq = 0;
    const makeItems = () =>
      Array.from(
        { length: ITEMS_PER_OP },
        () => "0x" + (seq++).toString(16).padStart(64, "0") + "cd".repeat(BLOB_BYTES - 32)
      );
    const opSigners = [signer1, signer1, signer1, signer1, signer2];
    const packedOps = [];
    for (let i = 0; i < OPS; i++) {
      const { packedArray, packed } = await buildOp(
        ethers,
        account,
        workload,
        opSigners[i],
        undefined,
        BigInt(i + 1) << 64n,
        makeItems(),
        chainId
      );
      const gasLimits = BigInt(packed.accountGasLimits);
      expect(gasLimits & ((1n << 128n) - 1n)).to.equal(CALL_GAS_LIMIT);
      expect(gasLimits >> 128n).to.equal(0n);
      expect(packed.preVerificationGas).to.equal(0n);
      expect(BigInt(packed.gasFees)).to.equal(0n);
      expect(packed.paymasterAndData).to.equal("0x");
      packedOps.push(packedArray);
    }

    const simulation = await simulate(ethers, pimlico, account, beneficiary, packedOps);
    expect(simulation.rejectedUserOps.length).to.equal(0);
    expect(simulation.gasUsed).to.be.greaterThan(0n);
    expect(simulation.gasUsed).to.be.at.most(KNOWN_PER_OP_GAS * BigInt(OPS));
    expect(await workload.count()).to.equal(0);
    expect(await account.getNonce(1)).to.equal(1n << 64n);

    const txGasLimit = bundleGasLimit(simulation.gasUsed);
    expect(txGasLimit).to.be.at.most(BUNDLE_GAS_CAP);

    const snapshot = await ethers.provider.send("evm_snapshot", []);
    try {
      const simTx = await pimlico
        .connect(anon)
        .filterOps07(packedOps, getAddress(beneficiary), getAddress(account), { gasLimit: SIMULATION_GAS_LIMIT });
      const simReceipt = await simTx.wait();
      const simEvents = simReceipt.logs
        .filter((log) => getAddress(log.address) === getAddress(account))
        .map((log) => account.interface.parseLog(log))
        .filter((parsed) => parsed?.name === "UserOperationEvent");
      expect(simEvents.length).to.equal(OPS);
      expect(simEvents.every((event) => event.args.success)).to.equal(true);
      expect(await workload.count()).to.equal(OPS * ITEMS_PER_OP);
    } finally {
      await ethers.provider.send("evm_revert", [snapshot]);
    }
    expect(await workload.count()).to.equal(0);
    expect(await account.getNonce(1)).to.equal(1n << 64n);

    const tx = await account.handleOps(packedOps, getAddress(beneficiary), { gasLimit: txGasLimit });
    const receipt = await tx.wait();
    expect(receipt.status).to.equal(1);

    const events = receipt.logs
      .filter((log) => getAddress(log.address) === getAddress(account))
      .map((log) => account.interface.parseLog(log))
      .filter((parsed) => parsed?.name === "UserOperationEvent");
    expect(events.length).to.equal(OPS);
    for (const event of events) {
      expect(event.args.success).to.equal(true);
      expect(event.args.actualGasCost).to.equal(0n);
      expect(event.args.actualGasUsed).to.equal(0n);
    }

    expect(await workload.count()).to.equal(OPS * ITEMS_PER_OP);
    expect(await workload.itemsBy(getAddress(signer1))).to.equal(4 * ITEMS_PER_OP);
    expect(await workload.itemsBy(getAddress(signer2))).to.equal(ITEMS_PER_OP);
    for (let i = 0; i < OPS; i++) {
      expect(await account.getNonce(i + 1)).to.equal((BigInt(i + 1) << 64n) | 1n);
    }
  });

  it("filters an invalid op while other simulated ops remain valid", async () => {
    const { account, workload, pimlico, signer1, signer2, beneficiary, ethers, chainId } =
      await loadFixtureLocal(setup);

    const items = () => Array.from({ length: 2 }, (_, i) => "0x" + (i + 1).toString(16).padStart(64, "0"));

    const valid0 = await buildOp(ethers, account, workload, signer1, undefined, 1n << 64n, items(), chainId);
    const invalid = await buildOp(ethers, account, workload, signer1, signer2, 2n << 64n, items(), chainId);
    const valid2 = await buildOp(ethers, account, workload, signer2, undefined, 3n << 64n, items(), chainId);
    const allOps = [valid0.packedArray, invalid.packedArray, valid2.packedArray];

    const simulation = await simulate(ethers, pimlico, account, beneficiary, allOps);
    expect(simulation.rejectedUserOps.length).to.equal(1);
    const invalidHash = await account.getUserOpHash(invalid.packedArray);
    expect(simulation.rejectedUserOps[0].userOpHash).to.equal(invalidHash);

    const validOps = [valid0.packedArray, valid2.packedArray];
    const tx = await account.handleOps(validOps, getAddress(beneficiary), {
      gasLimit: bundleGasLimit(simulation.gasUsed),
    });
    const receipt = await tx.wait();
    const events = receipt.logs
      .filter((log) => getAddress(log.address) === getAddress(account))
      .map((log) => account.interface.parseLog(log))
      .filter((parsed) => parsed?.name === "UserOperationEvent");
    expect(events.length).to.equal(2);
    expect(events.every((event) => event.args.success)).to.equal(true);
    expect(await workload.count()).to.equal(4);
  });

  it("reverts a low-gas front-run without burning the nonce or applying state", async () => {
    const { account, workload, signer1, anon, beneficiary, ethers, chainId } = await loadFixtureLocal(setup);

    let seq = 0;
    const items = Array.from(
      { length: ITEMS_PER_OP },
      () => "0x" + (seq++).toString(16).padStart(64, "0") + "cd".repeat(BLOB_BYTES - 32)
    );
    const op = await buildOp(ethers, account, workload, signer1, undefined, 1n << 64n, items, chainId);
    const hash = await account.getUserOpHash(op.packedArray);

    await expect(account.connect(anon).handleOps([op.packedArray], getAddress(beneficiary), { gasLimit: 500_000n }))
      .to.be.revertedWithCustomError(account, "UserOpOutOfGas")
      .withArgs(hash);
    expect(await account.getNonce(1)).to.equal(1n << 64n);
    expect(await workload.count()).to.equal(0);

    const tx = await account.handleOps([op.packedArray], getAddress(beneficiary), { gasLimit: 4_000_000n });
    const receipt = await tx.wait();
    const events = receipt.logs
      .filter((log) => getAddress(log.address) === getAddress(account))
      .map((log) => account.interface.parseLog(log))
      .filter((parsed) => parsed?.name === "UserOperationEvent");
    expect(events.length).to.equal(1);
    expect(events[0].args.success).to.equal(true);
    expect(await workload.count()).to.equal(ITEMS_PER_OP);
    expect(await account.getNonce(1)).to.equal((1n << 64n) | 1n);
  });

  it("reverts the whole bundle on later-op OOG, rolling back prefix state and nonces", async () => {
    const { account, workload, signer1, beneficiary, ethers, chainId } = await loadFixtureLocal(setup);

    let seq = 0;
    const ops = [];
    for (let i = 0; i < 3; i++) {
      const items = Array.from(
        { length: ITEMS_PER_OP },
        () => "0x" + (seq++).toString(16).padStart(64, "0") + "cd".repeat(BLOB_BYTES - 32)
      );
      ops.push(await buildOp(ethers, account, workload, signer1, undefined, BigInt(i + 1) << 64n, items, chainId));
    }
    const hashes = await Promise.all(ops.map((op) => account.getUserOpHash(op.packedArray)));
    const packedOps = ops.map((op) => op.packedArray);

    await expect(account.handleOps(packedOps, getAddress(beneficiary), { gasLimit: 7_000_000n }))
      .to.be.revertedWithCustomError(account, "UserOpOutOfGas")
      .withArgs(hashes[2]);
    expect(await workload.count()).to.equal(0);
    for (let i = 0; i < 3; i++) {
      expect(await account.getNonce(i + 1)).to.equal(BigInt(i + 1) << 64n);
    }

    const retry = await account.handleOps(packedOps, getAddress(beneficiary), { gasLimit: 10_000_000n });
    const receipt = await retry.wait();
    const events = receipt.logs
      .filter((log) => getAddress(log.address) === getAddress(account))
      .map((log) => account.interface.parseLog(log))
      .filter((parsed) => parsed?.name === "UserOperationEvent");
    expect(events.length).to.equal(3);
    expect(events.every((event) => event.args.success)).to.equal(true);
    expect(await workload.count()).to.equal(3 * ITEMS_PER_OP);
    for (let i = 0; i < 3; i++) {
      expect(await account.getNonce(i + 1)).to.equal((BigInt(i + 1) << 64n) | 1n);
    }
  });

  it("atomically rolls back at every underfunded gas boundary", async () => {
    const { account, workload, signer1, beneficiary, ethers, chainId } = await loadFixtureLocal(setup);

    let seq = 0;
    const packedOps = [];
    for (let i = 0; i < 3; i++) {
      const items = Array.from(
        { length: ITEMS_PER_OP },
        () => "0x" + (seq++).toString(16).padStart(64, "0") + "cd".repeat(BLOB_BYTES - 32)
      );
      const { packedArray } = await buildOp(
        ethers,
        account,
        workload,
        signer1,
        undefined,
        BigInt(i + 1) << 64n,
        items,
        chainId
      );
      packedOps.push(packedArray);
    }

    let succeeded = false;
    for (const gasLimit of [
      500_000n,
      1_000_000n,
      2_000_000n,
      4_000_000n,
      6_000_000n,
      7_000_000n,
      8_000_000n,
      9_000_000n,
      10_000_000n,
    ]) {
      try {
        const tx = await account.handleOps(packedOps, getAddress(beneficiary), { gasLimit });
        const receipt = await tx.wait();
        expect(receipt.status).to.equal(1);
        expect(await workload.count()).to.equal(3 * ITEMS_PER_OP);
        for (let i = 0; i < 3; i++) {
          expect(await account.getNonce(i + 1)).to.equal((BigInt(i + 1) << 64n) | 1n);
        }
        succeeded = true;
        break;
      } catch {
        expect(await workload.count()).to.equal(0);
        for (let i = 0; i < 3; i++) {
          expect(await account.getNonce(i + 1)).to.equal(BigInt(i + 1) << 64n);
        }
      }
    }
    expect(succeeded).to.equal(true);
  });
});
