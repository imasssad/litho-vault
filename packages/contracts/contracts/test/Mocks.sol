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

/**
 * The LithoVM ("Lithic") gateway, enough of it to drive the browser tests.
 *
 * A Lithic token has no EVM code: the app reads it by `eth_call`ing the gateway
 * precompile at 0x…f000 with `call(address,bytes32,bytes)`, where the selector is the
 * FULL keccak of the signature and both arguments and return value are LVAL envelopes.
 * No local chain has that precompile, so until now nothing below the SDK's unit tests
 * ever exercised the path — the Lithic rows simply never rendered in an e2e run, which
 * is how a balance row shipped showing a type caption where its price belongs.
 *
 * The e2e setup deploys this and copies its runtime code to the real gateway address
 * with `hardhat_setCode`, so the app under test reaches it through its ordinary code
 * path with nothing stubbed in the browser.
 *
 * It answers in real LVAL — `"LVAL" 0x01 | u16 count | tag | payload` — because the
 * SDK decodes strictly (wrong version, trailing byte or a second value all throw). A
 * mock that returned something looser would pass a test the real chain would fail.
 *
 * TEST ONLY. Never deployed; out of audit scope with the rest of this file.
 */
contract LithicGatewayMock {
    bytes5 private constant LVAL_HEADER = 0x4c56414c01;

    // The full keccak of each signature, not a 4-byte selector.
    bytes32 private constant NAME = keccak256("name()");
    bytes32 private constant SYMBOL = keccak256("symbol()");
    bytes32 private constant DECIMALS = keccak256("decimals()");
    bytes32 private constant TOTAL_SUPPLY = keccak256("total_supply()");
    bytes32 private constant BALANCE_OF = keccak256("balance_of(address)");

    mapping(address token => mapping(address holder => uint256)) public balanceOf;
    mapping(address token => string) public nameOf;
    mapping(address token => string) public symbolOf;

    error UnknownLithicSelector(bytes32 selector);
    error MalformedLvalArguments();

    /// @dev Storage does not travel with `hardhat_setCode`, so the setup calls these
    ///      AFTER planting the code, against the gateway address itself.
    function setToken(address token, string calldata name_, string calldata symbol_) external {
        nameOf[token] = name_;
        symbolOf[token] = symbol_;
    }

    function setBalance(address token, address holder, uint256 amount) external {
        balanceOf[token][holder] = amount;
    }

    /// @notice The gateway entry point: `call(address,bytes32,bytes)`.
    function call(address token, bytes32 selector, bytes calldata args) external view returns (bytes memory) {
        if (selector == NAME) return _string(nameOf[token]);
        if (selector == SYMBOL) return _string(symbolOf[token]);
        // decimals() answers a u64, not a u256 — the SDK checks the tag, so getting this
        // wrong here would hide exactly the kind of mismatch the check exists to catch.
        if (selector == DECIMALS) return _word(1, bytes32(uint256(18)));
        if (selector == TOTAL_SUPPLY) return _word(2, bytes32(uint256(1_000_000 ether)));
        if (selector == BALANCE_OF) return _word(2, bytes32(balanceOf[token][_address(args)]));
        revert UnknownLithicSelector(selector);
    }

    /// @dev One LVAL value whose payload is a 32-byte word: u64 (1), u256 (2), address (4).
    function _word(uint8 tag, bytes32 value) private pure returns (bytes memory) {
        return abi.encodePacked(LVAL_HEADER, uint16(1), tag, value);
    }

    /// @dev A string's payload is a u16 byte length and then the UTF-8 itself.
    function _string(string memory value) private pure returns (bytes memory) {
        bytes memory utf8 = bytes(value);
        return abi.encodePacked(LVAL_HEADER, uint16(1), uint8(6), uint16(utf8.length), utf8);
    }

    /// @dev The single address argument of `balance_of`: header (5) + count (2) + tag (1),
    ///      then its 32-byte word, of which an address is the low 20 bytes.
    function _address(bytes calldata args) private pure returns (address) {
        if (args.length != 40) revert MalformedLvalArguments();
        return address(uint160(uint256(bytes32(args[8:40]))));
    }
}
