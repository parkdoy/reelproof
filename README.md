# ReelProof

[한국어](#한국어) | [English](#english)

## 한국어

AI로 만든 영상을 공개하거나 고객에게 넘기기 전에, 사용한 도구의 **라이선스 근거**와 **AI 표시**에 빠진 것이 없는지 검수하는 에이전트입니다. 사람이 승인하면 서명된 증빙 ZIP을 만듭니다. [Fly.io Hack-mas 2026](https://fly.io/hackmas/) 출품작입니다.

### 풀려는 문제

영수증이 있어도 근거가 빠질 수 있습니다. 예를 들어 Suno 유료 구독 영수증이 있어도, 구독이 끝난 뒤 곡을 다운로드했다면 상업적으로 써도 된다는 근거가 부족합니다. 이런 빈틈은 날짜와 약관을 함께 봐야 보입니다.

### 동작 방식

1. 완성 영상과 AI로 만든 영상·음악·음성을 등록합니다.
2. 영수증이나 화면 캡처를 올리면 AI가 날짜와 요금제를 읽습니다.
3. **사람이 확인한 값만** 검수에 씁니다.
4. 판정은 공식 출처가 적힌 규칙이 합니다. AI는 상태를 정하지 않고, 무엇부터 고칠지만 안내합니다.
5. 사람이 승인하면 보고서와 자료를 묶고 Ed25519로 서명합니다.

보조 기능으로, 영상 속 말을 Deepgram으로 받아써 한국어·영어·일본어 자막(SRT, VTT)을 만들고 ZIP에 넣을 수 있습니다.

상태는 `evidence_present`(근거 있음), `evidence_missing`(근거 없음), `needs_review`(사람 확인 필요) 세 가지입니다.

```
웹 화면 · REST API · MCP
        │
Fly.io Sprite: Node.js 26, Fastify, SQLite, 로컬 파일, ffmpeg
  ├─ 규칙 엔진 (순수 함수, 공식 출처 포함)
  ├─ 작업 큐 (재시작해도 이어짐)
  └─ 매일 약관 변경 확인 (Automation)
        │  Sprites 커넥터 게이트웨이
     OpenAI, Deepgram
```

### Sprites를 쓰는 방식

- **커넥터:** OpenAI와 Deepgram을 Sprites 게이트웨이로 호출합니다. API 키가 코드와 Sprite 안에 없습니다.
- **잠들고 깨기:** 요청이 없으면 잠듭니다. 긴 작업 중에는 `sprite-env keep-awake`로 깨워 두고, 작업은 SQLite에 남아 재시작 뒤 이어집니다.
- **Automation:** 하루 한 번 깨어나 공식 약관 페이지를 읽습니다. 내용이 바뀌면 관련 결과를 `needs_review`로 표시합니다.

### 에이전트에서 쓰기

MCP 주소는 `<서비스 주소>/mcp`(Streamable HTTP)입니다. 안내는 `/llms.txt`, API 설명은 `/openapi.json`에 있습니다. 값 확인과 패키지 승인은 에이전트가 할 수 없습니다. 사람이 `review_url`에서 합니다.

### 실행

Node.js 24 이상이 필요합니다. 영상 확인과 자막에는 ffmpeg가 필요합니다.

```sh
npm ci
npm test
npm run build
npm start        # http://127.0.0.1:8080
```

환경 변수는 [.env.example](.env.example)에 있으며, 자동으로 읽히지 않으므로 직접 설정합니다. OpenAI와 Deepgram 호출은 Sprite 안에서만 됩니다. 다른 곳에서는 값을 직접 적어 검수할 수 있습니다. Sprite 설정과 시험 기록은 [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md)에 있습니다.

받은 ZIP은 [scripts/verify-package.mjs](scripts/verify-package.mjs)로 확인합니다. 공개 키는 `/v1/signing-key`에서 받습니다.

```sh
node scripts/verify-package.mjs package.zip public-key.pem
```

### 한계

- 법률 자문이 아닙니다. 영상을 써도 된다고 약속하지 않으며, 올린 자료가 진짜인지 확인하지 않습니다.
- 규칙은 Suno, ElevenLabs(EEA·영국·스위스 밖), Runway, YouTube와 TikTok의 AI 표시만 다룹니다. [규칙과 출처](docs/RULES.md)
- TikTok 페이지는 자동으로 읽을 수 없어 약관 변경을 사람이 확인해야 합니다.
- 서명은 발급 뒤 파일이 바뀌지 않았다는 것만 보여줍니다.
- 모든 자료는 7일 뒤 삭제됩니다. 한 접속 주소에서 하루 3개, 전체 하루 50개까지 등록할 수 있습니다.
- 가상 자료로만 시험했습니다. 실제 영수증을 얼마나 정확히 읽는지는 아직 모릅니다.
- 자막은 한국어, 영어, 일본어로 말하는 영상에서만 됩니다. 기계가 받아쓰고 번역하며, 정확한지는 확인하지 않습니다. 합성 음성으로만 시험했습니다.

## English

An agent that checks an AI-made video before you publish it or hand it to a client. It looks for gaps in the **licence evidence** for the tools you used and in **AI disclosure**. When a person approves, it issues a signed evidence ZIP. Made for [Fly.io Hack-mas 2026](https://fly.io/hackmas/).

### The problem

You can have the receipt and still be missing the evidence. Say you have a receipt for a paid Suno plan, but downloaded the song after the plan ended. The receipt alone does not show that commercial use is covered. You only see gaps like this when you compare the dates with the terms.

### How it works

1. Register the finished video and each AI-made clip, song and voice.
2. Upload receipts or screenshots. AI reads the dates and plans.
3. **Only values a person has confirmed** count in the check.
4. Rules with official sources decide the result. AI never sets a status. It only suggests what to fix first.
5. When a person approves, the report and files are packed and signed with Ed25519.

It can also transcribe the video with Deepgram, make Korean, English and Japanese captions (SRT and VTT), and add them to the ZIP.

There are three statuses: `evidence_present`, `evidence_missing` and `needs_review`.

```
Web pages, REST API, MCP
        │
Fly.io Sprite: Node.js 26, Fastify, SQLite, local files, ffmpeg
  ├─ Rule engine (pure functions with official sources)
  ├─ Job queue (continues after a restart)
  └─ Daily check of official terms (Automation)
        │  Sprites connector gateway
     OpenAI, Deepgram
```

### How it uses Sprites

- **Connectors:** OpenAI and Deepgram are called through the Sprites gateway. There is no API key in the code or in the Sprite.
- **Sleep and wake:** The Sprite sleeps when nobody uses it. Long jobs hold it awake with `sprite-env keep-awake`. Jobs are stored in SQLite and continue after a restart.
- **Automations:** Once a day it wakes to read the official terms. If a page changed, results that rely on it become `needs_review`.

### Use it from an agent

The MCP server is at `<service address>/mcp` (Streamable HTTP). See `/llms.txt` for guidance and `/openapi.json` for the API. An agent cannot confirm values or approve a package. A person does that at `review_url`.

### Run it

You need Node.js 24 or later, and ffmpeg to check videos and make captions.

```sh
npm ci
npm test
npm run build
npm start        # http://127.0.0.1:8080
```

[.env.example](.env.example) lists the environment variables. The file is not loaded for you, so set them yourself. OpenAI and Deepgram calls work only inside a Sprite. Elsewhere you can type the values by hand. Sprite setup and test records are in [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md) (Korean).

Check a ZIP with [scripts/verify-package.mjs](scripts/verify-package.mjs). The public key is at `/v1/signing-key`.

```sh
node scripts/verify-package.mjs package.zip public-key.pem
```

### Limits

- This is not legal advice. It does not promise that a video may be used, or check that an uploaded file is genuine.
- Rules cover only Suno, ElevenLabs (outside the EEA, UK and Switzerland), Runway, and AI disclosure on YouTube and TikTok. [Rules and sources](docs/RULES.md) (Korean)
- TikTok's page cannot be read automatically, so a person has to check it for changes.
- The signature only shows that the files have not changed since the package was issued.
- Everything is deleted after 7 days. One network address can start 3 projects a day, and everyone together 50.
- It has been tested only with made-up files. How well it reads real receipts is not known yet.
- Captions work only for videos spoken in Korean, English or Japanese. A machine transcribes and translates them, and nobody checks them. They have been tested only with synthetic voices.
