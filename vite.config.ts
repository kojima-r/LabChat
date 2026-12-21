import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import basicSsl from "@vitejs/plugin-basic-ssl";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = dirname(fileURLToPath(import.meta.url));

// Cubism SDK for Web 5 r.5。Live2D 公式配布物を手置きしたものでリポジトリには入っていない
// （CLAUDE.md の hand-placed assets 参照）。置き場所を変えたらこの1行だけ直せばよい。
// Framework のソースを直接バンドルする（同梱 Framework が Core 6 に追随していない
// pixi-live2d-display は使わない）。
const CUBISM_SDK = resolve(rootDir, "riken_live2d_controller/CubismSdkForWeb-5-r.5");

// Framework から実際に import しているもの。これを事前バンドルさせると
// dev で 44 個の個別モジュールを配信する代わりに 1 ファイルで済む。
const FRAMEWORK_ENTRIES = [
  "@framework/live2dcubismframework",
  "@framework/cubismmodelsettingjson",
  "@framework/math/cubismmatrix44",
  "@framework/model/cubismusermodel",
  "@framework/motion/cubismmotion",
  "@framework/motion/cubismmotionmanager",
  "@framework/motion/cubismexpressionmotion",
  "@framework/motion/cubismexpressionmotionmanager",
];

// LABCHAT_LAN=1（./run.sh が設定する）のとき、0.0.0.0 で待ち受けて LAN の他端末から
// アクセスできるようにする。getUserMedia（マイク）はセキュアコンテキストでしか動かず、
// LAN 越しの http はそれに該当しないため、あわせて自己署名証明書で HTTPS 化する
// （@vitejs/plugin-basic-ssl。初回アクセス時にブラウザの証明書警告を「詳細設定 →
// 続行」で通す必要がある）。素の `npm run dev` は従来どおり localhost 限定・HTTP のまま。
const lanMode = process.env.LABCHAT_LAN === "1";

export default defineConfig({
  plugins: [react(), ...(lanMode ? [basicSsl()] : [])],
  resolve: {
    alias: { "@framework": resolve(CUBISM_SDK, "Framework/src") },
  },
  optimizeDeps: {
    // SDK の Framework は node_modules の外のソースなので、既定では事前バンドルされず
    // dev で 1ファイルずつ配信されてしまう（44 リクエスト / 1.7MB）。明示して束ねる。
    include: FRAMEWORK_ENTRIES,
  },
  server: {
    host: lanMode ? true : undefined,
    watch: {
      // MicArrayX/ は別プロセスの Python プロジェクト（.venv 入り）。監視対象に入ると
      // inotify の上限を食い尽くして dev サーバーが ENOSPC で落ちる（実測）。
      ignored: ["**/MicArrayX/**", "**/.venv*/**", "**/agents/**", "**/voicevox/**"],
    },
    proxy: {
      // MicArrayX（MicArrayX/micarrayx/online/server.py）の SSE / 書き起こし API。
      // ブラウザから直接叩かずに中継するのは、LAN モード（HTTPS）から http の
      // サーバーへは mixed content で繋がらないため。既定ポート 8000 は
      // agents/arxiv_agent と同じなので、併用するなら片方を --port で動かして
      // LABCHAT_ARRAYX_URL で指す。
      "/arrayx": {
        target: process.env.LABCHAT_ARRAYX_URL ?? "http://127.0.0.1:8000",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/arrayx/, ""),
      },
      "/api": {
        target: "http://localhost:8787",
        changeOrigin: true,
      },
    },
  },
});
