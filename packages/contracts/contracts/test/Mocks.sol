// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.36;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ERC1155} from "@openzeppelin/contracts/token/ERC1155/ERC1155.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// @dev Test-only contracts. Not deployed to any network.

contract MockToken is ERC20 {
    constructor() ERC20("Mock LEP100", "MLEP") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

contract MockNFT is ERC721 {
    constructor() ERC721("Mock NFT", "MNFT") {}

    function mint(address to, uint256 id) external {
        _mint(to, id);
    }
}

contract MockMultiToken is ERC1155 {
    constructor() ERC1155("") {}

    function mint(address to, uint256 id, uint256 amount) external {
        _mint(to, id, amount, "");
    }
}

/// @dev Records calls so tests can check execution order and values.
contract CallRecorder {
    uint256 public count;
    uint256 public lastValue;
    bytes public lastData;
    address public lastSender;

    function record(uint256 tag) external payable returns (uint256) {
        count += 1;
        lastValue = msg.value;
        lastData = msg.data;
        lastSender = msg.sender;
        return tag * 2;
    }

    function fail() external pure {
        revert("CallRecorder: fail");
    }

    receive() external payable {}
}

/// @dev EIP-1271 contract signer controlled by one EOA (e.g. a hardware-wallet-backed contract).
contract MockContractSigner {
    address public owner;
    bool public forceInvalid;

    constructor(address owner_) {
        owner = owner_;
    }

    function setForceInvalid(bool value) external {
        forceInvalid = value;
    }

    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        if (forceInvalid) return 0xffffffff;
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(hash, signature);
        return err == ECDSA.RecoverError.NoError && recovered == owner ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }

    /// @dev Lets the controlling EOA act on-chain through this contract.
    function forward(address target, bytes calldata data) external returns (bytes memory) {
        require(msg.sender == owner, "not owner");
        (bool ok, bytes memory ret) = target.call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 0x20), mload(ret))
            }
        }
        return ret;
    }
}

/// @dev A call target that, when executed by the account, calls back into it with preset calldata
/// and records how the callback ended. Used to prove the reentrancy lock on every entry point.
contract ReentrancyProbe {
    address public account;
    bytes public callbackData;
    bool public callbackSucceeded;
    bytes public callbackRevertData;

    function configure(address account_, bytes calldata callbackData_) external {
        account = account_;
        callbackData = callbackData_;
    }

    function trigger() external payable {
        (bool ok, bytes memory ret) = account.call(callbackData);
        callbackSucceeded = ok;
        callbackRevertData = ret;
    }

    /// @dev Lets the probe act as a signer (it is registered as a CONTRACT signer in tests).
    function forward(bytes calldata data) external {
        (bool ok, bytes memory ret) = account.call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 0x20), mload(ret))
            }
        }
    }

    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        return 0xffffffff;
    }
}

/// @dev Returns a huge revert payload or burns gas; used for malicious-call tests.
contract MaliciousTarget {
    function returnBomb() external pure {
        assembly {
            revert(0, 10000)
        }
    }
}

/// @dev LEP100 token with an ERC-1363 style `transferAndCall` that calldata decoding does not
/// recognise, used to prove measured-outflow enforcement.
contract MockToken1363 is ERC20 {
    constructor() ERC20("Mock 1363", "M1363") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function transferAndCall(address to, uint256 amount, bytes calldata) external returns (bool) {
        _transfer(msg.sender, to, amount);
        return true;
    }

    /// ERC-1363 `approveAndCall`, as Autha's LVT-H7 uses it: grants a standing allowance through a
    /// selector the spend decoder does not name, moving nothing during the batch.
    function approveAndCall(address spender, uint256 amount, bytes calldata data) external returns (bool) {
        _approve(msg.sender, spender, amount);
        require(spender.code.length != 0, "ERC1363InvalidSpender");
        require(
            IApprovalSpender(spender).onApprovalReceived(msg.sender, amount, data)
                == IApprovalSpender.onApprovalReceived.selector,
            "ERC1363InvalidSpender"
        );
        return true;
    }
}

interface IApprovalSpender {
    function onApprovalReceived(address owner, uint256 value, bytes calldata data) external returns (bytes4);
}

/// @dev Accepts an ERC-1363 approval and pulls later, outside any vault batch (Autha LVT-H7).
contract ApprovalSpender is IApprovalSpender {
    function onApprovalReceived(address, uint256, bytes calldata) external pure returns (bytes4) {
        return IApprovalSpender.onApprovalReceived.selector;
    }

    function drain(address token, address from, address to, uint256 amount) external {
        IERC20(token).transferFrom(from, to, amount);
    }
}

/// @dev An implementation a vault must never reach: anyone sweeps its tokens (Autha LVT-H8).
contract EvilImplementation {
    function sweep(address token, address to) external {
        IERC20(token).transfer(to, IERC20(token).balanceOf(address(this)));
    }

    receive() external payable {}
}

/// @dev Token whose balanceOf always reverts.
contract BrokenBalanceToken {
    function balanceOf(address) external pure returns (uint256) {
        revert("broken");
    }

    function ping() external pure returns (bool) {
        return true;
    }
}

/// @dev ERC-20 whose `balanceOf` can be switched to revert mid-batch, and which moves tokens
/// through a selector the spend decoder does not recognize. Used to test that a balance going
/// from readable to unreadable within one execution is caught (the measured-outflow guard's
/// actual hidden-decrease defense), as opposed to a token unreadable from the start.
contract FlakyBalanceToken is ERC20 {
    bool public broken;

    constructor() ERC20("Flaky", "FLK") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setBroken(bool b) external {
        broken = b;
    }

    function balanceOf(address account) public view override returns (uint256) {
        require(!broken, "broken");
        return super.balanceOf(account);
    }

    function sneakyTransfer(address to, uint256 amount) external {
        _transfer(msg.sender, to, amount);
    }
}

/// @dev A DEX router as Autha's LVT-H1 Attack B uses one: it holds no balance of its own and
/// moves the caller's tokens through an allowance granted earlier. The vault cannot see what it
/// moves, which is the point of the finding.
contract MockRouter {
    function swapExactIn(address tokenIn, uint256 amountIn, address recipient) external returns (uint256) {
        IERC20(tokenIn).transferFrom(msg.sender, recipient, amountIn);
        return amountIn;
    }
}
