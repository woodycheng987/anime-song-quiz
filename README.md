# tanime · 動漫猜歌派對 ♪

從 [AnimeThemes.moe](https://animethemes.moe) 與 [VocaDB](https://vocadb.net) 開放資料庫即時真隨機抽題的動漫 OP/ED 與 VOCALOID 猜歌網頁遊戲。全面支援 **單人無限練習** 與 **好友多人線上開房對戰**（最多 12 人同房），零前端框架依賴、純靜態部署即可暢玩。

🔗 **Live Demo（線上立即玩）：[https://woodycheng987.github.io/anime-song-quiz/](https://woodycheng987.github.io/anime-song-quiz/)**

---

## ✨ 功能特色（Features）

### 👥 好友多人線上派對（Cloudflare Workers + Durable Objects）
- **全模式支援多人對戰**：
  - **🎵 聽歌猜動畫**：可選「從頭猜前奏」或「🔥 副歌空降（0:45）」，作答時呈現動態音浪封面，揭曉時翻轉海報。
  - **🎬 看影片猜動畫**：伺服器同步統一隨機起播比例（`startRatio`），全體觀看分秒不差的同一段 OP/ED（支援隨機空降順播 / 10 秒循環、有聲 / 靜音盲猜、NC 無字幕優先）；透過 Worker 邊緣快取＋上游請求合併，12 人同房每題仍最多只打上游 1 次，徹底防 503 限流。
  - **🎤 VOCALOID 猜歌**：答題前遮罩只聽聲音猜曲名、揭曉瞬間同步展開 YouTube PV；內建**多數決錯誤投票機制**，遇禁止嵌入影片自動全體同步切備用版本或無痛換題不扣局數。
  - **🎮 遊戲音樂猜歌（OSTDB × Apple Music 30 秒高音質）**：免登入、**100% 零廣告**！整合 [OSTDB](https://ostdb.net) 開放遊戲原聲帶庫（3,600+ 款官方遊戲 OST）與 iTunes 30 秒直連預覽，支援「全球熱門大作」、「日系／ACG 與獨立神作」與「全曲庫真隨機」，揭曉翻轉高解析遊戲 OST 封面並附 OSTDB / Apple Music 連結！
  - **🎲 派對混搭（多人限定）**：自由勾選 2～4 種模式，每題自動隨機切換聽歌／看影片／VOCALOID／遊戲音樂！
  - **📺 YouTube 自訂歌單猜歌（BYOK 自備金鑰）**：獨立頂部「📺 YT 歌單」工作坊入口！填入你自己的 YouTube Data API v3 金鑰（**僅儲存於本機瀏覽器 `localStorage`，絕不傳送給伺服器**）即可匯入任意公開／不公開歌單並**複選多份不同歌單自動去重混搭出題**（合計最多 2,000 首，自動清理 `[Official MV]` 等雜訊標籤、單首微調剔除與揭曉來源歌單），支援單人練歌或一鍵建立多人房（**只有房主需匯入，朋友進房免金鑰直接玩**）！
- **兩種經典對戰玩法（平衡化首殺＋後追計分）**：
  - **⚡ 競速積分（Speed Race）**：基礎 100 ＋ 速度加成最高 +100 ＋ **⚡ 首位答對（首殺）+40**；連勝權重微幅化（每連勝 +5，封頂 +25，防止滾雪球）；落後玩家答對即觸發 **🔥 追分加成（依落後差距 +20～+75）**，且房主可自由設定 **🔥 最後一題翻盤倍率（×1～×20 倍）**，隨時一發逆轉！
  - **🔔 極速搶答（Instant Steal）**：無搶答鈴直接開搶！全員完成音源真預載緩衝並倒數 `3 · 2 · 1 · GO` 同步開播後，第一位點選正確答案立即獨得 200 分（同樣適用微幅連勝＋🔥落後追分＋房主自訂最後一題翻盤倍率）並結束本題；選錯扣 50 分並喪失本題作答權，其餘玩家無縫繼續搶答！
- **派對互動、自訂圖片頭像與防作弊設計**：
  - **100% 伺服器權威裁決＋防檔名劇透**：由 Durable Object 在伺服器端抽題與計分，答題階段不下發正確答案，且 AnimeThemes 媒體透過匿名一次性 Token（`/m/:roomCode/:token`）代理，不暴露動畫檔名。
  - **三大獨立入口＆自訂圖片頭像**：「👤 單人練習」、「👥 好友派對」、「📺 YT 歌單」各自擁有專屬獨立頁面，派對名片支援 12 款內建頭像與**自行上傳本機圖片**（自動裁切壓縮並同步至好友大廳、YT 歌單、積分榜、投票氣泡、浮動彈幕與頒獎台）。
  - **全螢幕比例零捲動操作台**：依螢幕寬高比例自適應左右雙欄／三區佈局，遊玩時媒體、三大提示卡、選項與操作鈕同步呈現，無須上下捲動找按鈕。
  - **兩段式 Ready Barrier 同步起播**：全員媒體緩衝就位後同步解除遮罩並以校準時鐘倒數。
  - **派對氣氛細節**：6 碼房號與一鍵邀請連結（`?room=XXXXXX`）、12 種動漫頭像、觀戰席、即時積分榜、選項投票頭像氣泡（Vote Bubbles）、浮動表情彈幕、等候室＆對戰聊天室、自動漸進／個人扣分提示、房主斷線自動轉移、斷線重連秒回對局、最終冠亞季軍頒獎台＋趣味稱號＋本局完整歌單一鍵複製！

### 👤 單人無限練習 ＆ 全新視覺體驗
- **全新 Switch Party × Rhythm Studio 視覺系統**：溫暖米白點陣底（淺色）與霧面炭灰（深色），預設 **🌗 跟隨系統深淺模式自動切換**（零紫藍漸層、零霓虹發光），搭配 Joy-Con 紅藍分區、實體 3D 壓感按鍵、6 色獨立鍵帽選項板與播放中探出旋轉的黑膠唱片視覺，右上角另提供 **🔔 Web Audio 合成遊戲音效**。
- **沉浸式可收合設定抽屜**：進入單人對局後，設定面板自動收合至右上角「⚙️ 題庫設定」，讓聽歌、16:9 劇院影片與 VOCALOID 舞台享有滿版寬闊空間。
- **完整保留既有單人黑科技**：跨局 200 題去重記憶、同動畫防相鄰、全域單請求波次預下載 Blob 緩衝池（每波 3 支未快取影片／CD 15 秒／最高 8 題）、完整鍵盤快捷鍵與題庫深層分享連結（`?mode=video&vplay=clip10&...`）。

---

## 🚀 快速開始（Quick Start）

### 方式一：線上直接玩（推薦）
開啟 **[https://woodycheng987.github.io/anime-song-quiz/](https://woodycheng987.github.io/anime-song-quiz/)**，左側可直接開始單人練習，右側可輸入暱稱與頭像建立或加入好友房間。

### 方式二：在電腦本地執行（單人＋多人本機聯機開發）
1. 下載或 Clone 本專案：
   ```bash
   git clone https://github.com/woodycheng987/anime-song-quiz.git
   cd anime-song-quiz
   ```
2. **啟動前端（Windows 雙擊 [播放遊戲.bat](./播放遊戲.bat) 或執行指令）**：
   ```bash
   python server.py
   ```
3. **本機測試多人模式（零 npm 依賴！）**：
   開另一個終端機啟動內建的 Node.js 本地多人開發伺服器（執行與 Cloudflare Durable Object 相同的核心房間引擎）：
   ```bash
   node scripts/local-mp-dev.mjs 8787
   ```
   回到遊戲首頁右側點擊 **「⚙️ 伺服器」**，填入 `http://localhost:8787` 並儲存，即可開多個瀏覽器分頁立即實測完整多人對戰！

---

## 📁 專案結構（Modular Zero-Build Architecture）

專案已重構為零建置依賴的原生 ES Modules 架構，保留 `播放遊戲.bat` 與 GitHub Pages 免編譯即部署特性：

| 路徑 | 說明 |
| :--- | :--- |
| [index.html](./index.html) | 精簡語意骨架（四大視圖：入口大廳／多人等候室／統一對戰舞台／頒獎台） |
| [styles/](./styles/) | 設計系統樣式（`tokens.css`、`base.css`、`layout.css`、`stage.css`、`multiplayer.css`） |
| [src/api/](./src/api/) | AnimeThemes GraphQL（`animethemes.js`）、Bangumi ＆ Annict 台日榜（`rankings.js`）、VocaDB（`vocadb.js`）與 YouTube 自訂歌單匯入（`youtube-playlist.js`） |
| [src/media/](./src/media/) | 統一媒體控制器（`media-controller.js`）、波次 Blob 預下載池（`video-pool.js`）、YouTube 轉接層（`youtube-adapter.js`） |
| [src/game/](./src/game/) | 單人引擎（`solo-engine.js`）與多人對戰前端引擎（`multi-engine.js`） |
| [src/net/](./src/net/) | WebSocket 房間連線與自動重連（`room-client.js`）、Web Audio 合成音效（`sound-fx.js`） |
| [src/ui/](./src/ui/) | 大廳、等候室、對戰舞台、頒獎台、可收合設定抽屜與安全 DOM 工具 |
| [worker/](./worker/) | Cloudflare Worker＋SQLite Durable Object（`QuizRoomDO`）統一後端與邊緣快取媒體代理 |
| [tests/](./tests/) | Node 內建 `node:test` 自動化單元與房間狀態機測試 |
| [scripts/local-mp-dev.mjs](./scripts/local-mp-dev.mjs) | 零相依本機多人對戰開發伺服器 |
| [server.py](./server.py) / [播放遊戲.bat](./播放遊戲.bat) | 本地 Python 靜態伺服器與 Windows 一鍵啟動腳本 |
| [build-config.mjs](./build-config.mjs) / [deploy.yml](./.github/workflows/deploy.yml) | 建置期設定生成與 GitHub Pages 自動測試部署工作流 |

---

## 🛠️ 部署線上多人對戰（Cloudflare Workers Free Plan + GitHub Pages）

本專案的多人對戰後端採用 **SQLite-backed Durable Objects + WebSocket Hibernation API**，**Cloudflare Workers 免費方案即可免費部署**（每日 10 萬次請求、13,000 GB-s、5 GB 儲存），並與既有的影片邊緣快取代理整合於**同一個 Worker**！

### 1. 部署 Cloudflare Worker（含 Durable Objects）
```bash
cd worker
npx wrangler login
npx wrangler deploy
```
> 若你打算部署到自己的網域，請一併檢查 [worker/wrangler.toml](./worker/wrangler.toml) 中的 `ALLOWED_ORIGINS`，加入你的 GitHub Pages 或自訂網域（以逗號分隔）。

### 2. 設定 GitHub Pages Repository Secrets
前往 GitHub 儲存庫的 **Settings → Secrets and variables → Actions → Repository secrets**：

| Secret Name | 必填 | 說明 |
| :--- | :---: | :--- |
| `APP_MEDIA_PROXY_URL` | 強烈推薦 | 你的 Worker 代理前綴，例如 `https://anime-song-quiz-proxy.<subdomain>.workers.dev/?u=`（設定後**自動同時啟用**同源 Worker 的多人房間功能！） |
| `APP_MULTIPLAYER_URL` | 選填 | 若想將多人房間指向獨立 Worker 網址時覆寫用（留空時自動從 `APP_MEDIA_PROXY_URL` 推導） |
| `APP_GRAPHQL_URL` | 選填 | 預設為 `https://graphql.animethemes.moe/` |

設定完成後推送至 `main`（或手動執行 **Actions → Deploy to GitHub Pages**），CI 會自動執行 `node --test tests/*.test.mjs` 並部署完整靜態站台！

---

## 🧪 執行自動化測試

```bash
node --test tests/*.test.mjs
```

---

## 📜 資料來源與聲明

- 動畫資料、封面、音訊與 OP/ED 影片串流來自社群開放資料庫 **[AnimeThemes.moe](https://animethemes.moe)**，台日熱門榜單整合自 **[Bangumi](https://bgm.tv)** 與 **[Annict](https://annict.com)**。
- VOCALOID 曲目資料來自 **[VocaDB](https://vocadb.net)**，音源為 YouTube 嵌入播放器。
- 遊戲原聲帶索引來自開源資料庫 **[OSTDB](https://ostdb.net)**，30 秒試聽音訊與封面來自 Apple iTunes Lookup API。
- 主題曲音訊、影片與封面版權歸原權利人所有，本專案僅供個人娛樂與技術展示用途。
