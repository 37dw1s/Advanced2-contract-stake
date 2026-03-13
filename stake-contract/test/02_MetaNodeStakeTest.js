const { ethers, upgrades } = require("hardhat");
const { expect } = require("chai");

describe("MetaNodeStake 覆盖测试 (02)", function () {
  let admin, user1, user2;
  let erc20Contract, stakeProxyContract;
  const metaNodePerBlock = 100n;
  const rewardsPerBlockForPool0 = 50n; // Assuming pool 0 has half the weight or total weight is 20
  const blockHight = 10000;
  const unstakeLockedBlocks = 10;
  const zeroAddress = "0x0000000000000000000000000000000000000000";
  const provider = ethers.provider;

  // 为每个测试部署一套新的合约
  beforeEach(async function () {
    [admin, user1, user2] = await ethers.getSigners();

    // 部署 MetaNode 代币合约
    const erc20 = await ethers.getContractFactory("MetaNodeToken");
    erc20Contract = await erc20.connect(admin).deploy();
    await erc20Contract.waitForDeployment();
    const erc20Address = await erc20Contract.getAddress();

    // 部署 MetaNodeStake 代理合约
    const blockNumber = await provider.getBlockNumber();
    const metaNodeStake = await ethers.getContractFactory("MetaNodeStake");
    stakeProxyContract = await upgrades.deployProxy(
      metaNodeStake.connect(admin),
      [erc20Address, blockNumber, blockNumber + blockHight, metaNodePerBlock],
      { kind: "uups" },
    );
    await stakeProxyContract.waitForDeployment();

    // 添加一个 ETH 质押池 (pid 0) 和一个代币质押池 (pid 1)
    await stakeProxyContract
      .connect(admin)
      .addPool(zeroAddress, 10, 0, unstakeLockedBlocks, false);
    await stakeProxyContract
      .connect(admin)
      .addPool(erc20Address, 10, 0, unstakeLockedBlocks, false);

    // 为质押合约注入 MetaNode 代币作为奖励
    await erc20Contract
      .connect(admin)
      .transfer(
        await stakeProxyContract.getAddress(),
        ethers.parseEther("10000"),
      );
    // 为 user2 注入一些 ERC20 代币用于质押
    await erc20Contract
      .connect(admin)
      .transfer(user2.address, ethers.parseEther("500"));
  });

  it("处理用户存入 0 ETH 的情况，触发奖励更新", async function () {
    // 用户1 存入 10 ETH
    await stakeProxyContract
      .connect(user1)
      .depositETH({ value: ethers.parseEther("10") });

    // 挖取一些区块以累积奖励
    await provider.send("evm_mine", []);
    await provider.send("evm_mine", []);

    const pendingBefore = await stakeProxyContract.pendingMetaNode(
      0,
      user1.address,
    );
    expect(pendingBefore).to.be.gt(0);

    // 用户1 存入 0 ETH，这应该会结算待领取的奖励
    await stakeProxyContract
      .connect(user1)
      .depositETH({ value: ethers.parseEther("0") });

    const userInfo = await stakeProxyContract.user(0, user1.address);
    const pendingAfter = await stakeProxyContract.pendingMetaNode(
      0,
      user1.address,
    );

    // 存入 0 ETH 后，'pendingBefore' 的奖励现在应该在 userInfo.pendingMetaNode 中
    expect(userInfo.pendingMetaNode).to.eq(
      pendingBefore + rewardsPerBlockForPool0,
    );

    // 如果在存入 0 ETH 后没有挖取新区块，并且所有奖励都已转移到 userInfo.pendingMetaNode，则 view 函数 pendingMetaNode 应返回 0。
    // 由于 depositETH('0') 是一笔交易，它会挖取一个区块。因此 pendingAfter 将包含该区块的奖励。
    expect(pendingAfter).to.be.gt(0);
  });

  it("处理用户多次存入同一个资金池的情况", async function () {
    // 用户1 存入 10 ETH
    await stakeProxyContract
      .connect(user1)
      .depositETH({ value: ethers.parseEther("10") });
    let userInfo = await stakeProxyContract.user(0, user1.address);
    expect(userInfo.stAmount).to.eq(ethers.parseEther("10"));

    // 挖取区块
    await provider.send("evm_mine", []);
    await provider.send("evm_mine", []);

    // 用户1 再次存入 5 ETH
    await stakeProxyContract
      .connect(user1)
      .depositETH({ value: ethers.parseEther("5") });
    userInfo = await stakeProxyContract.user(0, user1.address); // 获取更新后的用户信息
    expect(userInfo.stAmount).to.eq(ethers.parseEther("15"));

    // 第二次存入后，第一阶段的奖励应该已转移到 userInfo.pendingMetaNode
    // pendingMetaNode 视图函数应该反映这个累积金额，
    // 加上自上次 finishedMetaNode 更新以来的任何新奖励。
    // 如果在存入和此检查之间没有挖取新区块，那么新产生的奖励部分应该为 0。
    const pendingViewFunction = await stakeProxyContract.pendingMetaNode(
      0,
      user1.address,
    );
    expect(userInfo.pendingMetaNode).to.be.gt(0); // 期望内部 pendingMetaNode 有奖励
    expect(pendingViewFunction).to.eq(userInfo.pendingMetaNode); // 如果没有新区块，视图函数应该反映内部状态
  });

  it("允许用户领取累积奖励", async function () {
    // 用户1 存入 10 ETH
    await stakeProxyContract
      .connect(user1)
      .depositETH({ value: ethers.parseEther("10") });

    // 挖取 10 个区块
    for (let i = 0; i < 10; i++) {
      await provider.send("evm_mine", []);
    }

    const pendingRewards = await stakeProxyContract.pendingMetaNode(
      0,
      user1.address,
    );
    expect(pendingRewards).to.be.gt(0);

    const balanceBefore = await erc20Contract.balanceOf(user1.address);
    await stakeProxyContract.connect(user1).claim(0);
    const balanceAfter = await erc20Contract.balanceOf(user1.address);

    expect(balanceAfter).to.be.gt(balanceBefore);
    expect(balanceAfter - balanceBefore).to.eq(
      pendingRewards + rewardsPerBlockForPool0,
    );

    const pendingAfterClaim = await stakeProxyContract.pendingMetaNode(
      0,
      user1.address,
    );
    expect(pendingAfterClaim).to.eq(0);
  });

  it("调用 massUpdatePools 时应更新所有资金池，并精确验证奖励计算", async function () {
    // 存入池 0 (ETH)
    await stakeProxyContract
      .connect(user1)
      .depositETH({ value: ethers.parseEther("10") });

    // 存入池 1 (ERC20)
    const stakeAmount = ethers.parseEther("100");
    await erc20Contract
      .connect(user2)
      .approve(await stakeProxyContract.getAddress(), stakeAmount);
    await stakeProxyContract.connect(user2).deposit(1, stakeAmount);

    // 挖取足够的区块，使奖励累积
    // 确保从 deposit(1) 到 massUpdatePools 之前，奖励累积的区块数为 50
    // 假设 deposit(1) 发生在一个区块，massUpdatePools 发生在一个区块，
    // 那么在 deposit(1) 和 massUpdatePools 之间，我们需要 49 个 evm_mine 来达到总共 50 个奖励区块
    for (let i = 0; i < 15; i++) {
      await provider.send("evm_mine", []);
    }

    // 获取 massUpdatePools 前的状态
    const pool0_before = await stakeProxyContract.pool(0);
    const pool1_before = await stakeProxyContract.pool(1);
    const blockNumberBeforeMassUpdate = await provider.getBlockNumber();

    const currentMetaNodePerBlock = await stakeProxyContract.MetaNodePerBlock();
    const currentTotalPoolWeight = await stakeProxyContract.totalPoolWeight();

    // 计算 pool 0 的预期 accMetaNodePerST
    let expectedAccMetaNodePerST_pool0 = pool0_before.accMetaNodePerST;
    if (pool0_before.stTokenAmount > 0) {
      const multiplier_contract_logic_pool0 =
        BigInt(blockNumberBeforeMassUpdate) + 1n - pool0_before.lastRewardBlock;
      const MetaNodeReward_pool0_test =
        (multiplier_contract_logic_pool0 *
          currentMetaNodePerBlock *
          pool0_before.poolWeight) /
        currentTotalPoolWeight;
      const accMetaNodePerSTIncrement0 =
        (MetaNodeReward_pool0_test * ethers.parseEther("1")) /
        pool0_before.stTokenAmount;
      expectedAccMetaNodePerST_pool0 =
        pool0_before.accMetaNodePerST + accMetaNodePerSTIncrement0;
    }

    // 计算 pool 1 的预期 accMetaNodePerST
    let expectedAccMetaNodePerST_pool1 = pool1_before.accMetaNodePerST;

    if (pool1_before.stTokenAmount > 0) {
      const multiplier_contract_logic_pool1 =
        BigInt(blockNumberBeforeMassUpdate) + 1n - pool1_before.lastRewardBlock;
      const MetaNodeReward_pool1_test =
        (multiplier_contract_logic_pool1 *
          currentMetaNodePerBlock *
          pool1_before.poolWeight) /
        currentTotalPoolWeight;
      const accMetaNodePerSTIncrement1 =
        (MetaNodeReward_pool1_test * ethers.parseEther("1")) /
        pool1_before.stTokenAmount;
      expectedAccMetaNodePerST_pool1 =
        pool1_before.accMetaNodePerST + accMetaNodePerSTIncrement1;
    }
    await stakeProxyContract.massUpdatePools();

    // 获取 massUpdatePools 后的状态
    const pool0_after = await stakeProxyContract.pool(0);
    const pool1_after = await stakeProxyContract.pool(1);
    const blockNumberAfterMassUpdate = await provider.getBlockNumber();

    expect(pool0_after.accMetaNodePerST).to.eq(expectedAccMetaNodePerST_pool0);
    expect(pool1_after.accMetaNodePerST).to.eq(expectedAccMetaNodePerST_pool1);
  });
});
