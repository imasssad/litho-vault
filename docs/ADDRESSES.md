# Published addresses

Generated from `deployments/*.json` by `npm run publish-addresses -w @litho-vault/launch`. Check any address
yourself with `npm run verify -w @litho-vault/launch` (see docs/LAUNCH_RUNBOOK.md).

## mainnet (chain 9005) — current

New vaults are created from this factory.

Deployed 2026-11-16T01:44:31.257Z by `0xf3Db3Dd66d2894C9aDd7b1B4a5cAEa2956c64cE7` from commit `5472e238b8bcda97a163c9540c94fa361ff82b34`.
Compiler 0.8.36; sources SHA-256 `3555fe34bfb1cd0eeb2a37966d0559c31567504ae48b9ac7b019515c46f16e07`.

| Contract | Address | Runtime code hash (keccak256) | Deployment tx |
|---|---|---|---|
| FreezeGuard | [`0x6a1bFb2d576DE588A0C3C7E98bA32CbeAd28463D`](https://lithoscan.ai/address/0x6a1bFb2d576DE588A0C3C7E98bA32CbeAd28463D) | `0xde02bc632de9cd5252b9af55e62ba028ccb8db08e17b868bcb74c3ba82197a34` | [0xb8b89b54…](https://lithoscan.ai/tx/0xb8b89b543944374067bb816331b00d66d1a10c84d70be473136e9fd4d142594d) |
| AITransactionGuard | [`0x6aa4C969ccb909a74feFEe511c7a6446B1022E7a`](https://lithoscan.ai/address/0x6aa4C969ccb909a74feFEe511c7a6446B1022E7a) | `0xd18e845365cd1b2a0e4ac505436cc7d132154f2df4b7811885c3ec2060ecf82d` | [0xe9eb2ea3…](https://lithoscan.ai/tx/0xe9eb2ea3a391a784887b98bbab6987fba3dcfc73925d114e70d381fd0b57f25c) |
| RecoveryGuard | [`0x9098fE4f7FddbA558Fd96F748d4E97D7CB5866C3`](https://lithoscan.ai/address/0x9098fE4f7FddbA558Fd96F748d4E97D7CB5866C3) | `0xc288a9e0dc978d2ab9c3e559c3a70456e1e5fe7650fc1e00d648607386589740` | [0x553a4315…](https://lithoscan.ai/tx/0x553a4315ac4ecac9bee01beb70cf2a09f48983d9b9fc6bd40881eff5b1f64d35) |
| SpendOracle | [`0x39Ba02a7551258FB74fFaF1ba31dfba2223a719E`](https://lithoscan.ai/address/0x39Ba02a7551258FB74fFaF1ba31dfba2223a719E) | `0xab2e0a4bd41e3366ec44c4ab9171c31c7f02b9aab44bd0b2f5dc2cf346489645` | [0xaa1f4b36…](https://lithoscan.ai/tx/0xaa1f4b362cfaf19995ebd6fc41f00347033cadacca03f73d56d6d9e7f62c41d1) |
| LithoVaultAccount | [`0x4CDF57695Da9f9355368dD36919B3912D4a2E251`](https://lithoscan.ai/address/0x4CDF57695Da9f9355368dD36919B3912D4a2E251) | `0xed6237f2861deb77dac5399fae1c53f82a804efa7082f074fcb3f087ad5bdf63` | [0x3cacdb5b…](https://lithoscan.ai/tx/0x3cacdb5b8aa11c593125eb33ab0045c7fa936b61aab0800a933030497e889af6) |
| LithoVaultFactory | [`0xE9A9532a5d2504bA2C431ED7fEE3d29dcfe706a7`](https://lithoscan.ai/address/0xE9A9532a5d2504bA2C431ED7fEE3d29dcfe706a7) | `0x73bcf39ff7abd9494dcbe70ca347ca0cecfdfd6501c92ab28bf0d5c66863ea0d` | [0xa7fef0f5…](https://lithoscan.ai/tx/0xa7fef0f556a865aa56d16e31c880e8856457d2e35b4d7374030277b005b07ede) |
| LithoVaultLens | [`0xa616445B54F185cb99ea50Da60a7b117b45063F0`](https://lithoscan.ai/address/0xa616445B54F185cb99ea50Da60a7b117b45063F0) | `0x0b26aff411612bfea32e983109c1232935833283f6c96c56518a0fc261864919` | [0x4f0b0413…](https://lithoscan.ai/tx/0x4f0b041391733b5bc3612694ce854727802b8a56ae19ddc3eab018f9e9e25b58) |

## mainnet (chain 9005) — superseded, still in use by vaults created from it

An earlier release. The contracts have no upgrade path, so vaults created from this factory keep running on it until their signers migrate them; the app still recognises them.

Deployed 2026-10-18T15:03:34.144Z by `0xf3Db3Dd66d2894C9aDd7b1B4a5cAEa2956c64cE7` from commit `12543ec62ebabd04df13703c7588136f0f690f92`.
Compiler 0.8.36; sources SHA-256 `73b5964c576fc0c22ae9deb4bdfec2bf617c32d9cbd9323150aa699017bdf95b`.

| Contract | Address | Runtime code hash (keccak256) | Deployment tx |
|---|---|---|---|
| FreezeGuard | [`0x82A7F3382be0654eee955B59ca0238502624547E`](https://lithoscan.ai/address/0x82A7F3382be0654eee955B59ca0238502624547E) | `0x0acdfdce91807595929d76d3c9eddcd1056677cdffb64e665de56c10ce98f07c` | [0x81b94215…](https://lithoscan.ai/tx/0x81b942155faa760490da87b17558f7385b92ae4b53b5fcac4b622bd182ce24bf) |
| AITransactionGuard | [`0x23c4684eeBD3191dd3b1303FeE6Cb9E7c7DbFD94`](https://lithoscan.ai/address/0x23c4684eeBD3191dd3b1303FeE6Cb9E7c7DbFD94) | `0x8ca5e2fc8b5994214a30248b68ac37abadbb5202cf177469cfc7034c6aba91e2` | [0x2ef792d4…](https://lithoscan.ai/tx/0x2ef792d4474687b83cb8bb2f4381e4da057207c244ed8dd6a6bac459305c4eb6) |
| RecoveryGuard | [`0x180Dc96d0D5C07CC8aca11eE076d095361f5e271`](https://lithoscan.ai/address/0x180Dc96d0D5C07CC8aca11eE076d095361f5e271) | `0xc288a9e0dc978d2ab9c3e559c3a70456e1e5fe7650fc1e00d648607386589740` | [0x0c29542f…](https://lithoscan.ai/tx/0x0c29542f6757bb3ba6fea3b5c2f70c3d0f745fa7c1c7400d60e0009c8c3c1dda) |
| LithoVaultAccount | [`0x0d3A04E3956D2d912E45AD701faFD4F735737E02`](https://lithoscan.ai/address/0x0d3A04E3956D2d912E45AD701faFD4F735737E02) | `0xee83f215479a190e4b78ed7d2345ab866150af11d9bb180839a4c3560fcf6c66` | [0x318665e0…](https://lithoscan.ai/tx/0x318665e087dfe4629cb3dd43a64ca2711bbbd2d02f029eb01a318837773a4136) |
| LithoVaultFactory | [`0x9842b6449764Fe12b277aA5E46f57a4E0Ee541c4`](https://lithoscan.ai/address/0x9842b6449764Fe12b277aA5E46f57a4E0Ee541c4) | `0xcb37caf3e3279e35c51066f11af39e56a817cac1b50c320928222c4bcb4c4f62` | [0xabbf03d5…](https://lithoscan.ai/tx/0xabbf03d5a45de6c0db58e4ee27c137ab288d9dee048dd8cdc70cd60abcabdafe) |
| LithoVaultLens | [`0x853aa683E19F359B7D611D2437e51E52ec613Fc8`](https://lithoscan.ai/address/0x853aa683E19F359B7D611D2437e51E52ec613Fc8) | `0x0b26aff411612bfea32e983109c1232935833283f6c96c56518a0fc261864919` | [0x65aaa683…](https://lithoscan.ai/tx/0x65aaa6839305058638243bb879cfc655ec48f6e7249b9a138e5a86f2a774d8be) |
