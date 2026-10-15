# LithoVault brand pack

The client's logo files, as delivered (2026-10-03). The app icons are generated from
`LithoVault_Logo_Only.png` (the colour mark):

| Where | File | How |
|---|---|---|
| Sidebar (web, extension, desktop) | `packages/ui/src/brand/lithovault-mark.png` | Mark, 128 px, transparent |
| Web start-up screen | `apps/web/public/boot-mark.png` | Same |
| Web favicon and home-screen icons | `apps/web/public/favicon-32.png`, `icon-192.png`, `icon-512.png`, `apple-touch-icon.png` | Mark on the dark Thanos background (#080809) |
| Extension | `apps/extension/public/icons/icon{16,32,48,128}.png` | Mark, transparent |
| Desktop | `apps/desktop/build/icon.png` | 1024 px, mark on a dark rounded tile |
| Mobile | `apps/mobile/assets/icon.png` (opaque, iOS) and `adaptive-icon.png` (Android, safe zone; also the splash) | Mark on #080809 / transparent |

The mark's globe and centre are cut-outs: they take the colour of whatever is behind them, which
is how the pack's black-background versions look too.
