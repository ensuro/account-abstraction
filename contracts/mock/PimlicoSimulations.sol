// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IEntryPoint} from "@account-abstraction/contracts/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "@account-abstraction/contracts/interfaces/PackedUserOperation.sol";

/// @dev Minimal PimlicoSimulations harness reproducing filterOps07's per-op simulation loop.
contract PimlicoSimulations {
  struct RejectedUserOp {
    bytes32 userOpHash;
    bytes revertReason;
  }

  struct FilterOpsResult {
    uint256 gasUsed;
    uint256 balanceChange;
    RejectedUserOp[] rejectedUserOps;
  }

  RejectedUserOp[] private _rejectedUserOps;

  function filterOps07(
    PackedUserOperation[] calldata userOps,
    address payable beneficiary,
    IEntryPoint entryPoint
  ) external returns (FilterOpsResult memory) {
    delete _rejectedUserOps;

    uint256 totalGasUsed;
    uint256 totalBalanceChange;

    for (uint256 i = 0; i < userOps.length; ++i) {
      PackedUserOperation[] memory singleOpArray = new PackedUserOperation[](1);
      singleOpArray[0] = userOps[i];

      uint256 balanceBefore = beneficiary.balance;
      uint256 gasBefore = gasleft();

      try entryPoint.handleOps(singleOpArray, beneficiary) {
        totalGasUsed += gasBefore - gasleft();
        totalBalanceChange += beneficiary.balance - balanceBefore;
      } catch (bytes memory revertReason) {
        bytes32 userOpHash = entryPoint.getUserOpHash(userOps[i]);
        _rejectedUserOps.push(RejectedUserOp({userOpHash: userOpHash, revertReason: revertReason}));
      }
    }

    return
      FilterOpsResult({gasUsed: totalGasUsed, balanceChange: totalBalanceChange, rejectedUserOps: _rejectedUserOps});
  }
}
