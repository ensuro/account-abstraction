# @ensuro/account-abstraction

Solidity contracts and off-chain helpers for forwarding signed user operations in Ensuro's
bridge23 / CashFlowLender flows.

The primary production contract is [`UnifiedForwarderAccount`](contracts/UnifiedForwarderAccount.sol),
a deliberately non-canonical, gas-optimized combination of an ERC-4337 account, entrypoint handler,
and ERC-2771 trusted forwarder. It is designed so that signer workers do not need to manage gas,
bundlers only validate/group/size operations, and a relayer owns transaction submission and gas-price
bidding.

## Design goals and responsibilities

The stack separates three concerns:

| Component            | Responsibility                                                                                                                                                                                                                                      |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **bridge23 signers** | Create and sign user operations for policy issuance/resolution. They do not estimate gas, bid on gas prices, prefund an EntryPoint, or manage fee refunds.                                                                                          |
| **Bundler**          | Collect operations from multiple bridge23 instances, simulate/profile them (for example via Pimlico's `filterOps07`), discard validation failures, group valid operations, and size the real bundle transaction. It does not own gas-price bidding. |
| **Relayer**          | Submit the bundle transaction, handle gas-price bidding/fee management, and own transaction operational concerns.                                                                                                                                   |

`UnifiedForwarderAccount` supports this split by:

- Merging account validation, entrypoint-like `handleOps`, and forwarding into one flat contract to
  remove cross-contract EntryPoint/proxy hops.
- Omitting prefund, refund, paymaster, deposit, stake, and beneficiary accounting. The transaction
  sender pays the chain directly; `beneficiary` is ignored and event fee fields are zero.
- Keeping bundle validation atomic, while isolating ordinary target reverts so one business failure
  does not roll back the rest of the bundle.
- Reverting the whole bundle on inner-call out-of-gas, so underfunded transactions and adversarial
  low-gas submissions cannot consume nonces without executing their operations.
- Binding the ERC-2771 sender append to an immutable target so signers cannot route forged trailing
  data through a plain call path.

## `UnifiedForwarderAccount` behavior

### UserOperation callData format

Each operation must have `op.sender == address(this)` and `op.callData` encoded as:

```text
4-byte selector tag ++ abi.encode(address signer, address target, uint256 value, bytes data)
```

The accepted selector tags are the `execute(address,address,uint256,bytes)` selector or the
`executeUserOp(...)` selector. The tag is only checked against this allow-list; it does not select
different behavior. The decoded tuple is always `(signer, target, value, data)`.

### Validation

All operations in a bundle are validated before any operation executes. For each operation:

1. `op.sender` must equal the account.
2. `callData` must start with one of the accepted selector tags.
3. The first ABI word after the tag is decoded as `signer`.
4. `userOpHash` is computed with the v0.7 layout bound to `address(this)` and `block.chainid`; the
   signature must recover `signer` over the EIP-191 signed-message hash.
5. `signer` must be an authorized signer.
6. The 2D nonce `(key, sequence)` must match `_nonceSeq[key]`; validation increments that sequence.

Because validation is atomic, any validation failure rolls back the entire transaction, including
all nonce increments from earlier operations in the bundle.

### Nonces

Nonces follow the ERC-4337 2D scheme: high 192 bits are an arbitrary key, low 64 bits are the
sequence. `getNonce(key)` returns the next packed nonce for that key.

The current producer scheme uses a fresh/random key per operation to allow multiple signers,
reordering, and dropping operations. The contract supports sequential sequences on a shared key too,
but signers/producers own nonce allocation.

### Execution

For each validated operation:

1. Decode `(signer, target, value, data)` from `callData[4:]`.
2. Build the payload:
   - when `target == erc2771Target`, append the recovered `signer` address to `data`;
   - otherwise, forward `data` unchanged.
3. Call `target.call{gas: callGasLimit, value: value}(payload)`, where `callGasLimit` is the low
   128 bits of the signed `accountGasLimits`.

Failures are handled as follows:

- **Ordinary target revert** (non-OOG): emit `UserOperationRevertReason` if return data is non-empty,
  emit canonical `UserOperationEvent` with `success = false`, keep the consumed nonce, and continue
  with the remaining operations.
- **Inner-call out-of-gas:** revert the entire bundle with `UserOpOutOfGas(userOpHash)`. All
  state, events, and nonce increments from earlier operations in the transaction are rolled back.
- **Successful target call:** emit canonical `UserOperationEvent` with `success = true`.

The OOG check is heuristic: it detects an empty-return failed call whose gas consumption reached the
forwarded cap (`min(callGasLimit, 63/64 of pre-call gas)`). An early empty `revert()` is treated as an
ordinary failure; a pathological empty revert that consumes essentially the entire forwarded budget
can be classified as OOG.

### Events and getters

- Canonical `IEntryPoint.UserOperationEvent` and `IEntryPoint.UserOperationRevertReason` signatures
  are emitted for indexer compatibility. `paymaster` is `address(0)`, and `actualGasCost` /
  `actualGasUsed` are always `0`.
- `getUserOpHash(PackedUserOperation)` exposes the account's own hash under the canonical method
  name. It is **not** the canonical v0.8 EIP-712 hash.
- `getNonce(uint192 key)` returns the next 2D nonce for `key`.
- `authorizedSigner(address)` exposes the signer allow-list.
- `erc2771Target()` is the immutable fixed forwarder target.

`handleOps` is permissionless. Signatures, nonces, the authorized-signer allow-list, and atomic
validation are what protect it. This also keeps no-`from` and `PimlicoSimulations` trace/call
simulation working without caller gating.

### Access control and deployment

- The constructor takes `(authority, erc2771Target_, signers[])`. Zero addresses are rejected.
- Initial signers are seeded directly in the constructor.
- `setAuthorizedSigner(signer, authorized)` is gated by OpenZeppelin `AccessManaged` through the
  external `authority` AccessManager.
- `erc2771Target` is immutable. Changing it requires deploying a new account.
- `UnifiedForwarderAccount` is not upgradeable.

**Deployment invariant:** `erc2771Target` must be the only ERC-2771 contract that trusts this account
as a forwarder. Another ERC-2771 contract that trusts this account could be attacked through the
plain path by a signer supplying forged trailing sender bytes.

## Assumptions and limitations

- **Not a canonical ERC-4337 implementation.** There is no canonical EntryPoint dependency,
  `initCode`/factory support, paymaster, aggregator, stake/deposit, prefund/refund, or beneficiary
  payment. `beneficiary` is ignored, gas accounting in events is zero, and the hash/signing domain is
  account-specific rather than the v0.8 EntryPoint EIP-712 domain. Standard bundlers/indexers may need
  custom integration.
- **Trusted signers and producers.** Authorized signers are trusted bridge23 keys. A compromised
  signer can call arbitrary targets with arbitrary data and value. There is no per-target allow-list.
  Producers are trusted to build well-formed `callData`; malformed tuple data with a valid signature
  can revert during decode and roll back the whole bundle.
- **Trusted targets.** Targets are expected to be controlled/audited Ensuro contracts. The account
  has no reentrancy guard; nonces are consumed before the external call, which prevents replaying the
  same signed operation during a callback.
- **Whole-bundle atomicity for validation and OOG.** Validation errors and inner OOG revert all
  operations, state, and nonce changes in the bundle. Only ordinary non-OOG target reverts are
  isolated and consume their operation's nonce.
- **Gas provisioning is off-chain.** The signed `callGasLimit` is only an execution upper bound; the
  contract does not perform upfront gas estimation or reserve a full `callGasLimit` of headroom.
  EIP-150 can reduce the gas actually forwarded. The bundler/relayer must fund the outer transaction
  adequately and size it from simulation; underfunding triggers an OOG and reverts the whole bundle.
- **Simulation is not on-chain validation.** Per-operation simulation/filtering (for example Pimlico's
  `filterOps07`) and all-or-nothing validation by the bundler are operational requirements. The
  contract only isolates ordinary target reverts and atomically reverts on validation/OOG.
- **No signer rotation without the authority.** Signer add/remove depends on the configured external
  AccessManager; losing or misconfiguring the authority affects signer management.
- **Vendored dependency modifications.** Contracts under `contracts/dependencies/` are intentionally
  patched OpenZeppelin derivatives used by the reference accounts (for example, `FrozenTime.sol`
  pins `block.timestamp` to year 3000 for `AccessManagerAccount`). Do not replace them with stock
  OpenZeppelin blindly.

## Reference integration (operational, not contract invariants)

The bridge/bundler/relayer currently choose concrete gas parameters that `UnifiedForwarderAccount`
does not enforce or assume:

- Signers sign `callGasLimit = 16,000,000` as an upper bound/placeholder; current userOps use zero
  `verificationGasLimit`, `preVerificationGas`, paymaster fields, and gas fees. The contract hashes
  these fields but does not price or interpret them.
- The bundler simulates each operation through `PimlicoSimulations.filterOps07` inside a high-gas
  trace (currently a 300M budget), catches per-operation validation reverts for filtering, measures
  execution gas, and sizes the real transaction from measured gas × 1.2, capped around 16M.
- `PimlicoSimulations` in `contracts/mock/` is the test harness replicating this per-operation
  validation loop; `test/test-unified-forwarder-actual-usage.js` exercises this flow with
  16M-`callGasLimit` operations and then executes the bundle.
- The relayer owns gas-price bidding and transaction submission. None of these numeric choices are
  protocol guarantees of the account contract.

## Other contracts in this repository

| File                                    | Description                                                                                                                 |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `contracts/AccessControlAccount.sol`    | Earlier/general-purpose ERC-4337 `BaseAccount` using OpenZeppelin `AccessControl` roles (`WITHDRAW_ROLE`, `EXECUTOR_ROLE`). |
| `contracts/AccessManagerAccount.sol`    | Earlier/general-purpose `BaseAccount` using a patched OpenZeppelin `AccessManager` and `FrozenTime`.                        |
| `contracts/ERC2771ForwarderAccount.sol` | UUPS-upgradeable `BaseAccount` acting as an ERC-2771 trusted forwarder with signer/executor authorization.                  |
| `contracts/mock/`                       | Test-only mocks and workload/simulation harnesses.                                                                          |
| `js/userOp.js`                          | ESM helpers to pack, hash, default, and sign `PackedUserOperation` values.                                                  |

## Development and testing

Node 22 is required (`.nvmrc`). The project uses Hardhat 3 with ESM config.

```shell
npm ci
npx hardhat compile
npx hardhat test
```

- Fork-based tests use Polygon mainnet fixtures and require `ALCHEMY_URL` pointing to a Polygon
  archive RPC.
- Unified-account and actual-usage tests run locally without a fork:
  ```shell
  npx hardhat test test/test-unified-forwarder-account.js
  npx hardhat test test/test-unified-forwarder-actual-usage.js
  npx hardhat test test/test-unified-forwarder-perf.js
  ```
- Gas statistics / coverage:
  ```shell
  npx hardhat test --gas-stats
  npx hardhat test --coverage
  ```
- Lint, format, and contract sizes:
  ```shell
  npm run solhint
  npm run prettier
  npx hardhat contract-size list
  ```

CI runs compile, Solidity lint, tests/gas stats, coverage, and contract-size reporting. npm
publishing runs on `v*` tags; build a package locally with:

```shell
scripts/make-npm-package.sh <version> [target-dir]
```

## Security and license

Report security issues to `security@ensuro.co`. Contract sources are Apache-2.0 licensed unless a
different SPDX identifier is present (vendored dependencies and the Pimlico simulation mock retain
their MIT headers).
