# tanime · 猜動漫歌 ♪

從 [AnimeThemes.moe](https://animethemes.moe) 開放資料庫即時抽題的動漫片頭／片尾曲（OP / ED）猜歌與猜影片網頁遊戲，支援純靜態線上遊玩與本地伺服器執行。

🔗 **Live Demo（線上立即玩）：[https://woodycheng987.github.io/anime-song-quiz/](https://woodycheng987.github.io/anime-song-quiz/)**

---

## ✨ 功能特色（Features）

- **雙獨立遊戲模式**：
  - **🎵 聽歌猜動畫**：純音訊串流猜歌模式，支援 **🔥 跳至副歌 (0:45)** 與背景預熱下一首音檔。
  - **🎬 看影片猜動畫**：獨立的 OP/ED 動畫影片猜題模式，支援雙片源切換、兩種隨機播放方式與 4 槽位預載：
    - **⚡ 雙片源自由切換**：
      - **openings.moe（預設推薦）**：收錄 **2,913 首**精選無字幕 OP/ED，提供 **MP4 + WebM 雙格式**（支援手機 Safari）且無 503 限流，可安心開啟 **4 槽全速預載（同時預載接下來 3 題）**。
      - **AnimeThemes**：涵蓋 **1963 ～ 2026 最新番**、日文原名與精確年份篩選，採 HTML5 `#t=` Media Fragment 減少 Range 請求，搭配 503 限流保護冷卻與自動重試。
    - **🎲 隨機空降順播 / ⏱️ 隨機 10 秒短片段**：自動避開片頭／片尾容易露作品名的區段隨機起播，載入跳轉完成前自動遮罩防第 0 秒暴雷，並提供「🎲 隨機換片段」按鈕；揭曉答案後解鎖完整進度條。
    - **🔊 有聲 / 🔇 靜音盲猜開局預設**：可於開局自由設定「影音同步（預設有聲）」或「純看畫面（預設靜音盲猜）」，遊玩中亦可隨時切換。
    - **自適應大畫面與 4 槽位預載**：依螢幕寬度自動延展劇院比例（支援全螢幕 `F`），內建 4 個 `<video>` 切換槽位（1 播放 + 最多 3 背景循序預載，可於 `0 / 1 / 2 / 3` 自由調整）。
- **高隨機真抽題與日文原名優先**：串接 AnimeThemes 官方 `animethemeShuffle` 伺服器端真隨機 GraphQL 端點，搭配跨局防重複記憶（`localStorage`）與同作品防相鄰機制，動畫名稱、歌名與歌手皆優先顯示日文原名（`native`）。
- **年代快捷與題庫挑戰連結（Deep Link）**：
  - 支援 **1963 ～ 最新年份**自由區間設定與一鍵年代快捷（「經典 ~90s」、「2000s」、「2010s」、「近五年新番」、「全部年份」），搭配三種難易度（3 / 4 / 6 選 1）與「僅限片頭 (OP)」。
  - 支援複製完整模式與篩選條件的分享網址（如 `?mode=video&vplay=clip10&vaudio=muted&from=2015&to=2025`）。
- **完整鍵盤快捷鍵與本局歷程**：
  - `1`～`6` 選答案、`Space` 播放/暫停、`←` / `→` 倒退/快轉、`C` 跳副歌（聽歌模式）、`R` 隨機換片段（影片模式）、`M` 靜音、`H` 依序開提示、`N` 下一題/略過。
  - 自動保存個人歷史「最高分 / 最高連對」與音量設定（`localStorage`），並即時記錄「📜 本局答題歷程」。

---

## 🚀 快速開始（Quick Start）

### 方式一：線上直接玩（推薦）
直接開啟 **[https://woodycheng987.github.io/anime-song-quiz/](https://woodycheng987.github.io/anime-song-quiz/)**，在右側切換 **「🎵 聽歌猜動畫」** 或 **「🎬 看影片猜動畫」**，設定條件後點擊開始即可遊玩。

### 方式二：在電腦本地執行
1. 下載或 Clone 本專案：
   ```bash
   git clone https://github.com/woodycheng987/anime-song-quiz.git
   cd anime-song-quiz
   ```
2. **Windows 一鍵啟動**：雙擊 [播放遊戲.bat](./播放遊戲.bat)（會自動偵測系統中的 Python 啟動 [server.py](./server.py) 並開啟瀏覽器）。
3. **跨平台指令啟動**（避免瀏覽器 `file://` 跨網域或 Referrer 限制）：
   ```bash
   python server.py
   # 或使用任意靜態 HTTP 伺服器：
   python -m http.server 8080
   ```

---

## 📁 專案結構與金鑰安全對照表（Project Structure & Secret Safety）

本專案採用建置期設定生成機制，確保敏感設定或自訂代理端點不進入 Git 版控：

| 檔案路徑 | 版控狀態 | 用途與安全說明 |
| :--- | :---: | :--- |
| [index.html](./index.html) | ✅ Committed | 遊戲主程式（聽歌／看影片雙模式介面、GraphQL 抽題、隨機片段播放器與快捷鍵） |
| [config.example.js](./config.example.js) | ✅ Committed | 前端設定範本（僅含公開預設端點，不含任何私密金鑰） |
| `config.js` | 🚫 Gitignored | 本地或 CI 建置期動態產生的執行期設定檔（已列入 `.gitignore`） |
| [build-config.mjs](./build-config.mjs) | ✅ Committed | 零依賴 Node.js 建置腳本，從環境變數自動產生 `config.js` |
| [_headers](./_headers) | ✅ Committed | 靜態主機安全標頭（`nosniff`、`DENY`、`no-referrer` 等） |
| [server.py](./server.py) | ✅ Committed | 本地 Python 標準庫伺服器（含靜態白名單、`/graphql` 快取與 `/media` 安全代理） |
| [播放遊戲.bat](./播放遊戲.bat) | ✅ Committed | Windows 本地快速啟動批次檔 |
| [.github/workflows/deploy.yml](./.github/workflows/deploy.yml) | ✅ Committed | GitHub Pages 雙階段（`build` → `deploy`）自動部署工作流 |
| [.gitignore](./.gitignore) | ✅ Committed | 排除 `config.js`、`.env*`、`_site/` 與暫存檔 |

---

## 🛠️ 自架與自動化部署指南（Self-Hosting & CI/CD Deployment）

### 1. 本地自訂端點設定
若想在本地覆寫 API 端點或啟用本地媒體代理，可複製範本建立 `config.js`：
```bash
cp config.example.js config.js
```
或直接由 `build-config.mjs` 產生：
```bash
node build-config.mjs
```

### 2. GitHub Pages 自動部署（已內建）
本專案已配置 [.github/workflows/deploy.yml](./.github/workflows/deploy.yml)，將 `build` 與 `deploy` 拆分為兩個獨立 Job，每次推送至 `main` 分支（或手動觸發 `workflow_dispatch`）時自動打包 `index.html`、`config.js` 與 `_headers` 至 `_site/` 並部署至 GitHub Pages。

若日後需要透過環境變數注入自訂代理網址，可於 GitHub 儲存庫的 **Settings → Secrets and variables → Actions → Repository secrets** 新增以下選填變數（無須加引號或逗號，未設定時自動採用官方預設端點）：

| Secret Name | 必填 | 預設值 / 說明 |
| :--- | :---: | :--- |
| `APP_GRAPHQL_URL` | 選填 | 預設為 `https://graphql.animethemes.moe/` |
| `APP_API_BASE` | 選填 | 選填之備用 REST 代理網址（預設留空） |
| `APP_MEDIA_PROXY_URL` | 選填 | 選填之媒體串流代理前綴（預設留空，由瀏覽器直接串流） |

---

## 📜 資料來源與聲明

- 動畫資料、封面、音訊與 OP/ED 影片串流皆來自社群維護的開放資料庫 **[AnimeThemes.moe](https://animethemes.moe)**。
- 主題曲音訊、影片與封面圖像之版權歸原動畫製作委員會、唱片公司與相關權利人所有，本專案僅供個人娛樂與技術展示用途。
