import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import {
  SignerType,
  baseFixture,
  createAccount,
  deploySystem,
  isSigner,
} from "./helpers";

describe("01 · Factory and initialization", function () {
  async function systemFixture() {
    const system = await deploySystem();
    const [deployer, alice, bob, carol, dave] = await ethers.getSigners();
    return { ...system, deployer, alice, bob, carol, dave };
  }

  it("predicts the CREATE2 address and deploys there", async function () {
    const { factory, alice, bob, carol, dave } = await loadFixture(systemFixture);
    const signers = [alice.address, bob.address, carol.address];
    const types = [SignerType.KEY, SignerType.KEY, SignerType.KEY];
    const salt = ethers.id("treasury-1");
    const predicted = await factory.predictAddress(dave.address, signers, types, 2, 1, salt);
    await expect(factory.connect(dave).createAccount(signers, types, 2, 1, salt))
      .to.emit(factory, "AccountCreated")
      .withArgs(predicted, dave.address, salt, signers, types, 2, 1);
    expect(await ethers.provider.getCode(predicted)).to.not.equal("0x");
    expect(await factory.isAccount(predicted)).to.equal(true);
  });

  it("binds the address to creator, salt and initial configuration", async function () {
    const { factory, alice, bob, carol, dave } = await loadFixture(systemFixture);
    const signers = [alice.address, bob.address, carol.address];
    const types = [SignerType.KEY, SignerType.KEY, SignerType.KEY];
    const salt = ethers.id("s");
    const base = await factory.predictAddress(dave.address, signers, types, 2, 1, salt);
    expect(await factory.predictAddress(alice.address, signers, types, 2, 1, salt)).to.not.equal(base);
    expect(await factory.predictAddress(dave.address, signers, types, 3, 1, salt)).to.not.equal(base);
    expect(await factory.predictAddress(dave.address, [alice.address, bob.address, dave.address], types, 2, 1, salt)).to.not.equal(base);
    expect(await factory.predictAddress(dave.address, signers, types, 2, 1, ethers.id("t"))).to.not.equal(base);
    // The same creator + salt + config cannot be deployed twice.
    await factory.connect(dave).createAccount(signers, types, 2, 1, salt);
    await expect(factory.connect(dave).createAccount(signers, types, 2, 1, salt)).to.be.reverted;
  });

  it("refuses an implementation or guards without code", async function () {
    const { implementation, spendOracle, signatureOracle, deployer } = await loadFixture(systemFixture);
    const Factory = await ethers.getContractFactory("LithoVaultFactory");
    await expect(Factory.deploy(deployer.address, ethers.ZeroAddress)).to.be.revertedWithCustomError(
      Factory,
      "InvalidImplementation",
    );
    const Account = await ethers.getContractFactory("LithoVaultAccount");
    await expect(
      Account.deploy(
        deployer.address,
        await implementation.getAddress(),
        await spendOracle.getAddress(),
        await signatureOracle.getAddress(),
      ),
    ).to.be.revertedWithCustomError(implementation, "NotAuthorized");

    // The signature oracle is checked too, and by the base constructor, so it is rejected before
    // the guards are even looked at. A vault wired to a verifier without code could not approve.
    await expect(
      Account.deploy(
        await implementation.getAddress(),
        await implementation.getAddress(),
        await spendOracle.getAddress(),
        deployer.address,
      ),
    ).to.be.revertedWithCustomError(implementation, "NotAuthorized");
  });

  it("initializes signers, threshold, human minimum and epoch", async function () {
    const { account, alice, bob, carol } = await loadFixture(baseFixture);
    const [signers, types] = await account.getSigners();
    expect(signers).to.deep.equal([alice.address, bob.address, carol.address]);
    expect(types.map(Number)).to.deep.equal([1, 1, 1]);
    expect(await account.threshold()).to.equal(2n);
    expect(await account.minHumanApprovals()).to.equal(1n);
    expect(await account.configEpoch()).to.equal(1n);
    expect(await account.signerCounts()).to.deep.equal([3n, 0n, 0n]);
    expect(await isSigner(account, alice.address)).to.equal(true);
    expect(await account.standard()).to.equal("LEP100-15");
    expect(await account.standardVersion()).to.equal(1n);
  });

  it("cannot be initialized twice, and the implementation is locked", async function () {
    const { account, implementation, alice } = await loadFixture(baseFixture);
    await expect(
      account.initialize([alice.address], [SignerType.KEY], 1, 1, ethers.ZeroAddress),
    ).to.be.revertedWithCustomError(account, "AlreadyInitialized");
    await expect(
      implementation.initialize([alice.address], [SignerType.KEY], 1, 1, ethers.ZeroAddress),
    ).to.be.revertedWithCustomError(
      implementation,
      "AlreadyInitialized",
    );
  });

  describe("rejects invalid initial configurations", function () {
    const cases: Array<[string, (a: string[]) => [string[], number[], number, number], string]> = [
      ["no signers", () => [[], [], 1, 1], "InvalidThreshold"],
      ["length mismatch", (a) => [[a[0], a[1]], [1], 1, 1], "InvalidThreshold"],
      ["zero threshold", (a) => [[a[0], a[1]], [1, 1], 0, 1], "InvalidThreshold"],
      ["threshold above approvers", (a) => [[a[0], a[1]], [1, 1], 3, 1], "InvalidThreshold"],
      ["threshold that would need an agent", (a) => [[a[0], a[1]], [1, 3], 2, 1], "InvalidThreshold"],
      ["guardians do not count toward the threshold", (a) => [[a[0], a[1]], [1, 4], 2, 1], "InvalidThreshold"],
      ["zero human minimum", (a) => [[a[0], a[1]], [1, 1], 2, 0], "InvalidThreshold"],
      ["human minimum above humans", (a) => [[a[0], a[1]], [1, 3], 2, 2], "InvalidThreshold"],
      ["human minimum above threshold", (a) => [[a[0], a[1]], [1, 1], 1, 2], "InvalidThreshold"],
      ["duplicate signer", (a) => [[a[0], a[0]], [1, 1], 1, 1], "DuplicateSigner"],
      ["zero address signer", () => [[ethers.ZeroAddress], [1], 1, 1], "InvalidSigner"],
      ["NONE signer type", (a) => [[a[0]], [0], 1, 1], "InvalidSigner"],
      ["CONTRACT signer without code", (a) => [[a[0], a[1]], [1, 2], 1, 1], "InvalidSigner"],
    ];
    for (const [name, build, error] of cases) {
      it(name, async function () {
        const { factory, implementation, alice, bob } = await loadFixture(systemFixture);
        const [signers, types, threshold, minHuman] = build([alice.address, bob.address]);
        await expect(
          factory.createAccount(signers, types, threshold, minHuman, ethers.id(name)),
        ).to.be.revertedWithCustomError(implementation, error);
      });
    }

    it("more than 50 signers", async function () {
      const { factory, implementation } = await loadFixture(systemFixture);
      const signers = Array.from({ length: 51 }, () => ethers.Wallet.createRandom().address);
      await expect(
        factory.createAccount(signers, signers.map(() => 1), 2, 1, ethers.id("many")),
      ).to.be.revertedWithCustomError(implementation, "TooManySigners");
    });
  });

  it("accepts native LITHO, ERC-721 and ERC-1155 and advertises interfaces", async function () {
    const { account, deployer } = await loadFixture(baseFixture);
    const addr = await account.getAddress();
    await expect(deployer.sendTransaction({ to: addr, value: 5n }))
      .to.emit(account, "Deposit")
      .withArgs(deployer.address, 5n);
    const nft = await (await ethers.getContractFactory("MockNFT")).deploy();
    await nft.mint(deployer.address, 7);
    await nft["safeTransferFrom(address,address,uint256)"](deployer.address, addr, 7);
    expect(await nft.ownerOf(7)).to.equal(addr);
    const multi = await (await ethers.getContractFactory("MockMultiToken")).deploy();
    await multi.mint(deployer.address, 1, 10);
    await multi.mint(deployer.address, 2, 10);
    await multi.safeTransferFrom(deployer.address, addr, 1, 4, "0x");
    await multi.safeBatchTransferFrom(deployer.address, addr, [1, 2], [1, 2], "0x");
    expect(await multi.balanceOf(addr, 1)).to.equal(5n);
    for (const id of ["0x01ffc9a7", "0x150b7a02", "0x4e2312e0", "0x1626ba7e"]) {
      expect(await account.supportsInterface(id)).to.equal(true);
    }
    expect(await account.supportsInterface("0xffffffff")).to.equal(false);
  });

  it("supports mixed signer classes at creation", async function () {
    const { factory, alice, bob, carol, dave } = await loadFixture(systemFixture);
    const contractSigner = await (await ethers.getContractFactory("MockContractSigner")).deploy(dave.address);
    const account = await createAccount(
      factory,
      [alice.address, await contractSigner.getAddress(), bob.address, carol.address],
      [SignerType.KEY, SignerType.CONTRACT, SignerType.AGENT, SignerType.RECOVERY],
      2,
      2,
    );
    expect(await account.signerCounts()).to.deep.equal([2n, 1n, 1n]);
  });
});
