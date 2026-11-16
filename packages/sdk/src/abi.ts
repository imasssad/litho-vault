import { Interface } from "ethers";
import {
  AITransactionGuardAbi,
  BatchSimulatorAbi,
  FreezeGuardAbi,
  LithoVaultAccountAbi,
  LithoVaultFactoryAbi,
  LithoVaultLensAbi,
  RecoveryGuardAbi,
  SignatureOracleAbi,
  VaultImplementationRegistryAbi,
} from "./generated/contracts";

export {
  AITransactionGuardAbi,
  BatchSimulatorAbi,
  FreezeGuardAbi,
  LithoVaultAccountAbi,
  LithoVaultFactoryAbi,
  LithoVaultLensAbi,
  RecoveryGuardAbi,
  SignatureOracleAbi,
  VaultImplementationRegistryAbi,
};
export { BATCH_SIMULATOR_RUNTIME, VAULT_PROXY_RUNTIME } from "./generated/contracts";

export const ERC20_ABI = [
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address owner) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function transferFrom(address from, address to, uint256 amount) returns (bool)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function increaseAllowance(address spender, uint256 addedValue) returns (bool)",
  "function decreaseAllowance(address spender, uint256 subtractedValue) returns (bool)",
  "function transferAndCall(address to, uint256 amount, bytes data) returns (bool)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
] as const;

export const ERC721_ABI = [
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function balanceOf(address owner) view returns (uint256)",
  "function safeTransferFrom(address from, address to, uint256 tokenId)",
  "function safeTransferFrom(address from, address to, uint256 tokenId, bytes data)",
  "function transferFrom(address from, address to, uint256 tokenId)",
  "function approve(address to, uint256 tokenId)",
  "function setApprovalForAll(address operator, bool approved)",
  "function supportsInterface(bytes4 interfaceId) view returns (bool)",
] as const;

export const ERC1155_ABI = [
  "function balanceOf(address account, uint256 id) view returns (uint256)",
  "function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes data)",
  "function safeBatchTransferFrom(address from, address to, uint256[] ids, uint256[] amounts, bytes data)",
  "function setApprovalForAll(address operator, bool approved)",
  "function supportsInterface(bytes4 interfaceId) view returns (bool)",
] as const;

export const ERC165_ABI = ["function supportsInterface(bytes4 interfaceId) view returns (bool)"] as const;
export const ERC1271_ABI = ["function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)"] as const;

export const INTERFACE_ID = {
  ERC721: "0x80ac58cd",
  ERC1155: "0xd9b67a26",
  ERC1271: "0x1626ba7e",
} as const;

export const accountInterface = new Interface(LithoVaultAccountAbi as unknown as string);
export const factoryInterface = new Interface(LithoVaultFactoryAbi as unknown as string);
export const lensInterface = new Interface(LithoVaultLensAbi as unknown as string);
export const aiGuardInterface = new Interface(AITransactionGuardAbi as unknown as string);
export const recoveryGuardInterface = new Interface(RecoveryGuardAbi as unknown as string);
export const freezeGuardInterface = new Interface(FreezeGuardAbi as unknown as string);
export const simulatorInterface = new Interface(BatchSimulatorAbi as unknown as string);
export const erc20Interface = new Interface(ERC20_ABI);
export const erc721Interface = new Interface(ERC721_ABI);
export const erc1155Interface = new Interface(ERC1155_ABI);
