import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import basicSsl from "@vitejs/plugin-basic-ssl";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";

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

// ---- 中継先（/api と /arrayx）を起動中に差し替える仕組み ----
// パネル（src/components/ConnectionsPanel.tsx）から GET/PUT /__labchat/connections で
// 読み書きする。Vite の proxy は起動時に http-proxy を1つ作り、その options オブジェクトを
// リクエストのたびに読み直すので（{...options} で毎回コピー）、configure で受け取った
// options の target を書き換えれば、dev サーバーを再起動せずに次のリクエストから行き先が変わる。
// この口を Express ではなく Vite に置くのは、/api の行き先を間違えても直せるようにするため
// （Express 側に置くと、行き先を誤った時点でその API 自体に届かなくなる）。
type ProxyName = "api" | "arrayx";
const PROXY_NAMES: ProxyName[] = ["api", "arrayx"];
const PROXY_DEFAULTS: Record<ProxyName, string> = {
  api: "http://localhost:8787",
  arrayx: process.env.LABCHAT_ARRAYX_URL ?? "http://127.0.0.1:8000",
};
// 生存確認に叩くパス。ただの「ポートが開いている」ではなく相手が本物かを見たいので、
// それぞれのサーバーにしか無いパスにする（404 なら別物か古いプロセス）。
const PROXY_PROBE_PATHS: Record<ProxyName, string> = {
  api: "/api/connections",
  arrayx: "/api/config",
};
// パネルで保存した値。.labchat/ は .gitignore 済み。既定値に戻すとキーごと消す
// （既定値のコピーを保存すると、後で環境変数や既定を変えても古い値が勝ち続けるため）。
const PROXY_STORE = resolve(rootDir, ".labchat/proxy-targets.json");

function loadSavedTargets(): Partial<Record<ProxyName, string>> {
  try {
    const raw = JSON.parse(readFileSync(PROXY_STORE, "utf8"));
    const out: Partial<Record<ProxyName, string>> = {};
    for (const name of PROXY_NAMES) {
      const v = raw?.[name];
      if (typeof v === "string" && normalizeTargetUrl(v)) out[name] = normalizeTargetUrl(v)!;
    }
    return out;
  } catch {
    return {};
  }
}

/** http(s)://host[:port] だけを受け付け、末尾のパスなどは落として正規化する。不正なら null。 */
function normalizeTargetUrl(value: string): string | null {
  try {
    const u = new URL(value.trim());
    if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname) return null;
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

const savedTargets = loadSavedTargets();
const proxyTargets: Record<ProxyName, string> = { ...PROXY_DEFAULTS, ...savedTargets };
// configure で受け取る、http-proxy が実際に参照している options（target を書き換える対象）
const liveProxyOptions: Partial<Record<ProxyName, { target?: unknown }>> = {};

async function probeTarget(url: string, path: string) {
  try {
    const r = await fetch(url + path, { signal: AbortSignal.timeout(1500) });
    // SSE などで本文を読み切らないまま放置しないよう捨てる
    void r.body?.cancel().catch(() => {});
    return { reachable: true, httpStatus: r.status };
  } catch (e) {
    const err = e as { name?: string; cause?: { code?: string }; message?: string };
    const error = err.name === "TimeoutError" ? "timeout" : (err.cause?.code ?? err.message ?? String(e));
    return { reachable: false, error };
  }
}

async function describeProxy(name: ProxyName) {
  const url = proxyTargets[name];
  return {
    id: name,
    url,
    defaultUrl: PROXY_DEFAULTS[name],
    saved: savedTargets[name] !== undefined,
    status: await probeTarget(url, PROXY_PROBE_PATHS[name]),
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((ok, ng) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => {
      body += c;
      if (body.length > 10_000) ng(new Error("body too large"));
    });
    req.on("end", () => ok(body));
    req.on("error", ng);
  });
}

function sendJson(res: ServerResponse, status: number, data: unknown) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(data));
}

function connectionsPlugin(): Plugin {
  return {
    name: "labchat-connections",
    configureServer(server) {
      server.middlewares.use("/__labchat/connections", async (req, res) => {
        try {
          const name = (req.url ?? "/").split("?")[0].replace(/^\/+|\/+$/g, "");
          if (req.method === "GET" && name === "") {
            return sendJson(res, 200, { connections: await Promise.all(PROXY_NAMES.map(describeProxy)) });
          }
          if (req.method === "PUT" && (PROXY_NAMES as string[]).includes(name)) {
            const key = name as ProxyName;
            const body = JSON.parse((await readBody(req)) || "{}");
            // url: null（または既定値と同じ）は「既定に戻す」
            let next = PROXY_DEFAULTS[key];
            if (body.url != null) {
              const normalized = normalizeTargetUrl(String(body.url));
              if (!normalized) return sendJson(res, 400, { error: `invalid url: ${body.url}` });
              next = normalized;
            }
            proxyTargets[key] = next;
            const opts = liveProxyOptions[key];
            if (opts) opts.target = next;
            if (next === PROXY_DEFAULTS[key]) delete savedTargets[key];
            else savedTargets[key] = next;
            mkdirSync(dirname(PROXY_STORE), { recursive: true });
            writeFileSync(PROXY_STORE, JSON.stringify(savedTargets, null, 2) + "\n");
            server.config.logger.info(`[connections] /${key} -> ${next}`, { timestamp: true });
            return sendJson(res, 200, await describeProxy(key));
          }
          sendJson(res, 404, { error: "not found" });
        } catch (e) {
          sendJson(res, 500, { error: String(e) });
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), connectionsPlugin(), ...(lanMode ? [basicSsl()] : [])],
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
      ignored: ["**/.labchat/**", "**/MicArrayX/**", "**/.venv*/**", "**/agents/**", "**/voicevox/**"],
    },
    proxy: {
      // MicArrayX（MicArrayX/micarrayx/online/server.py）の SSE / 書き起こし API。
      // ブラウザから直接叩かずに中継するのは、LAN モード（HTTPS）から http の
      // サーバーへは mixed content で繋がらないため。既定ポート 8000 は
      // agents/arxiv_agent と同じなので、併用するなら片方を --port で動かして
      // LABCHAT_ARRAYX_URL で指す。
      // 行き先はパネルから差し替えられる（上の connectionsPlugin）。
      "/arrayx": {
        target: proxyTargets.arrayx,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/arrayx/, ""),
        configure: (_proxy, opts) => {
          liveProxyOptions.arrayx = opts;
        },
      },
      "/api": {
        target: proxyTargets.api,
        changeOrigin: true,
        configure: (_proxy, opts) => {
          liveProxyOptions.api = opts;
        },
      },
    },
  },
});
