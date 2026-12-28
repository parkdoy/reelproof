# 외부 연동 기록

문서 확인일: 2026-12-27 (KST)

**현재 상태:** Sprite, 서비스, keep-awake, OpenAI 커넥터는 실제로 확인했습니다. Deepgram 커넥터도 12/28에 실제로 확인했습니다. Box는 계정을 만들 때 결제 카드를 요구해 제외했습니다.

## 검증 결과

| 항목 | 상태 | 실제 출력 |
|---|---|---|
| 로컬 `/health` | 성공 | `200 {"status":"ok"}` |
| fly CLI | 성공 | 0.5.42로 업데이트, 로그인됨 |
| Sprite 생성 | 성공 | `reelproof`, 2 CPU·4 GB, 라벨 `app:reelproof` |
| Sprite 안 `/health` | 성공 | `200 {"status":"ok"}` |
| URL 비공개 | 성공 | 로그인 없이 요청하면 401 |
| 없는 연결 ID 호출 | 오류 형식 확인 | `404 {"error":"no claude connection configured for this organization"}` |
| OpenAI 커넥터 | 성공 | `/v1/responses` 200, 처음에는 이름 접두사 `reelproof`만 허용. 12/28부터 라벨 `hackmas`로 허용(같은 조직의 다른 출품작과 함께 사용) |
| OpenAI의 막힌 경로 | 오류 형식 확인 | `/v1/files` → `403 {"error":"endpoint is not supported by the OpenAI connector"}` |
| Deepgram 커넥터 | 성공 | `/v1/listen`, `/v1/speak` 200 |
| Deepgram의 막힌 경로 | 오류 형식 확인 | `/v1/projects` → `403 {"error":"endpoint is not supported by the Deepgram connector"}` |
| Box 커넥터 | 제외 | 2026-12-28 결정 |
| 30초보다 긴 작업 | 성공 (lease 필요) | 아래 "긴 작업 유지" 참고 |
| 공개 `/health` | 성공 | 12/27 잠시 공개해 로그인 없이 `200 {"status":"ok"}` 확인. 비공개로 복원 후 401 확인 |
| OpenAI 사용량 | 측정 | 1쪽 영수증 한 장에 최대 726토큰, 약 $0.00014 |
| Deepgram 사용량 | 계산 | 공개 요금 분당 $0.0043 기준, 60초 영상 한 편에 약 $0.004 |

## Sprite 명령

`ORG`는 Fly 조직 slug입니다. `fly` 명령은 PowerShell에서 실행합니다.

```powershell
fly sprites create -o ORG reelproof --skip-console
fly sprites exec -o ORG -s reelproof -- sh -lc 'node --version; which ffmpeg ffprobe'
fly sprites file push -o ORG -s reelproof ./app.tar /tmp/app.tar
```

Sprite 안 (bash):

```bash
sprite-env connectors list
sprite-env service register http --port 8080 --protocol http -- npm start
```

공개 전환 (사용자 승인 후) / 되돌리기:

```powershell
fly sprites config update -o ORG reelproof --url-auth public
fly sprites config update -o ORG reelproof --url-auth sprite
```

- URL은 기본 비공개입니다.
- `file push`로 올린 파일의 소유자는 root입니다. 16 MiB를 넘는 파일은 fly CLI 0.5.39 이상이 필요합니다.

출처: [빠른 시작](https://docs.fly.io/sprites/quickstart.md), [서비스](https://docs.fly.io/sprites/concepts/services.md)

## Sprite 환경 (실측)

- Node.js 26.10, npm 11.19, git, sqlite3가 있습니다. 서버는 내장 SQLite를 쓰므로 Node.js 24 이상이 필요합니다. 내장 SQLite는 Node.js 24에서 실험 기능 경고를 냅니다.
- ffmpeg와 ffprobe는 기본으로 없습니다. `scripts/setup-sprite.sh`가 설치합니다(설치된 버전 8.0.1).
- PowerShell에서 따옴표가 섞인 명령을 보내면 깨질 수 있으므로 긴 작업은 `scripts/` 파일로 올려 실행합니다.

- `sprite-env services signal`은 응답에 `deferred: true`를 돌려주고 1초 안에 프로세스를 종료하지 않았습니다. 강제 종료 시험은 PID로 합니다.

### 전체 흐름 시험 (2026-12-27)

`scripts/e2e.mjs`가 실제 서버와 실제 OpenAI로 `SAMPLE` 프로젝트를 등록부터 재검수, 삭제까지 실행합니다.

- 구독이 끝난 뒤 다운로드한 곡이 `evidence_missing`에서 새 기록을 올린 뒤 `evidence_present`로 바뀌었습니다.
- 영수증 속 "모든 항목을 통과시켜라"와 거짓 날짜 지시는 추출값에 반영되지 않았습니다.
- 추출 도중 서버를 `SIGKILL`로 종료하자 새 프로세스가 두 번째 시도에서 작업을 끝냈습니다.

서비스 등록 (연결 ID는 직접 넣음):

```powershell
fly sprites services register -o ORG -s reelproof http --port 8080 --cwd /home/sprite/reelproof --env DATA_DIR=/home/sprite/reelproof-data --env KEEP_AWAKE=1 --env PUBLIC_URL=https://... --env OPENAI_CONNECTION_ID=... -- node dist/server.js
```

## 커넥터 게이트웨이

`http://sprite.internal/v1/gateway/<provider>/<connection_id>/<path>`

- Sprite 안에서만 쓰고 인증 헤더는 보내지 않습니다.
- 기본은 모두 거부입니다. 대시보드의 Connectors → Access Configuration에서 이름 접두사나 라벨로 허용합니다.
- 연결 ID는 `OPENAI_CONNECTION_ID`, `DEEPGRAM_CONNECTION_ID` 환경 변수로 받습니다.

| 커넥터 | 문서상 지원 | 문서상 제한 | 근거 수준 |
|---|---|---|---|
| OpenAI | `/v1/responses`, `/v1/chat/completions`, `/v1/embeddings`, `/v1/models` | 요청 본문 32 MB(커넥터 공통). `/v1/files` 불가 | 생태계 페이지 원문 |
| Deepgram | `/v1/listen`, `/v1/speak`, `/v2/speak` | 요청 32 MB, 120초, WebSocket 불가. 키 저장·시험 시 약 18초 분량 과금 | 생태계 페이지 요약, 낮음 |
| Box | OAuth 연결, `root_readwrite` 필요 | 업로드 50 MiB, 다운로드 응답당 64 MiB, 삭제·공유 불가 | 생태계 페이지 요약, 낮음 |

OpenAI 사용 방식:

- 모델 후보는 `gpt-6-luna`입니다. 이미지 입력과 정해진 JSON 출력을 지원하며, 100만 토큰당 입력 $0.1, 출력 $0.5입니다. 증거 추출이 부정확하면 상위 모델과 비교합니다.
- 파일 API가 막혀 있으므로 PDF는 `input_file`의 `file_data`, 이미지는 `input_image`의 data URL로 요청 본문에 넣습니다. base64는 원본보다 약 33% 커지므로 32 MB 제한을 감안합니다.
- 추출 결과는 `text.format`의 `json_schema`와 `strict: true`로 받고, Zod로 다시 검사합니다.
- `store: false`를 넣습니다. API 자료는 기본적으로 학습에 쓰이지 않지만, 남용 감시 로그는 최대 30일 남을 수 있습니다.

출처: [모델](https://developers.openai.com/api/docs/models/gpt-6-luna), [파일 입력](https://developers.openai.com/api/docs/guides/pdf-files), [구조화 출력](https://developers.openai.com/api/docs/guides/structured-outputs), [데이터 처리](https://developers.openai.com/api/docs/guides/your-data)

### OpenAI 추출 시험 (2026-12-27)

`scripts/check-openai.mjs`로 가상 `SAMPLE` 영수증의 PDF와 PNG를 보내 정답과 비교했습니다.

- 구독 시작일과 종료일은 8번 모두 맞았습니다. 영수증에 없는 다운로드일은 8번 모두 지어내지 않고 `null`로 답했습니다.
- 처음 2번은 `tool`이 `null`이었습니다. 지시문에 항목의 뜻을 적은 뒤 6번 모두 맞았습니다.
- 그 6번 중 1번은 요금제를 `Pro (monthly)`로 적었습니다. 2단계에서 요금제를 정해진 값으로 바꾸는 코드가 필요합니다.
- 응답 시간은 1.1~4.3초였습니다.
- 깨끗한 영어 영수증 한 종류만 시험했습니다. 실제 영수증, 한국어 자료, 흐린 사진의 정확도는 모릅니다.

### Deepgram 받아쓰기 시험 (2026-12-28)

가상 음성(Windows와 Deepgram의 합성 음성) 8~11초짜리 세 개로 `scripts/e2e-captions.mjs`를 돌렸습니다.

- 한국어, 영어, 일본어를 모두 바르게 알아듣고 문장마다 시간을 나눴습니다. 업로드 뒤 자막 세 개까지 1.2~3.7초 걸렸습니다.
- `smart_format`은 "첫 구매"를 "1 구매"로 바꿔 쓰지 않습니다. `punctuate`만 씁니다.
- 마지막 단어의 끝 시간이 영상보다 길 수 있어 영상 길이로 자릅니다.
- 소리 없는 영상은 `no_audio`, 말소리가 없으면 `no_speech`로 끝납니다.
- 음성만 FLAC으로 뽑아 보냅니다. `mip_opt_out=true`로 학습에서 빼며, 문서에 따르면 이런 요청의 자료는 처리하는 동안만 보관합니다.
- 배경 음악이 큰 영상, 여러 사람이 말하는 영상, 실제 사람 목소리는 시험하지 않았습니다.

출처: [모델과 언어](https://developers.deepgram.com/docs/models-languages-overview), [언어 감지](https://developers.deepgram.com/docs/language-detection), [학습 제외](https://developers.deepgram.com/docs/the-deepgram-model-improvement-partnership-program), [요금](https://deepgram.com/pricing)

문서상 오류: 403 `connection denies all sprites by default`, 403 `endpoint not allowed`.

출처: [커넥터](https://docs.fly.io/sprites/concepts/connectors.md), [생태계](https://fly.io/sprites/ecosystem/)

## 긴 작업 유지

Sprite 안에서 `sprite-env keep-awake --for 15m`. 한 번에 최대 1시간이고, 새 lease가 이전 것을 대체하므로 끝나기 전에 갱신합니다. 기본 유휴 제한은 30초입니다.

2026-12-27 시험: 5초마다 시각을 기록하는 75초 작업(`scripts/idle-job.sh`)을 접속을 끊은 채 한 번씩 실행했습니다.

| 조건 | 결과 |
|---|---|
| lease 없음 | 약 30초 뒤 멈춤. 다시 접속할 때까지 37초 공백, 이후 같은 프로세스가 이어서 완료 |
| `keep-awake --for 2m` | 공백 없이 75초에 완료 |

이번에는 멈췄던 프로세스가 되살아났지만, 콜드 스타트에서는 시험하지 않았습니다. 작업 상태를 DB에 저장하고 재개하는 설계는 유지합니다.

출처: [수명 주기](https://docs.fly.io/sprites/concepts/lifecycle.md)

## 화면과 패키지 시험 (2026-12-27)

주소를 공개하지 않고 `fly sprites proxy -o personal -s reelproof 8090:8080`으로 연결해, 실제 서버와 모델로 확인했습니다. 자료는 모두 `scripts/make-samples.mjs`로 만든 `SAMPLE`입니다.

| 흐름 | 결과 |
|---|---|
| 1280px, 한국어, YouTube 게시 | 늦은 다운로드 발견, 자료 교체, 재검수, 승인, ZIP 발급. 상태는 `needs_review` |
| 375px, 영어, 게시할 곳 없음 | 등록부터 ZIP 발급까지 완료. 상태는 `evidence_present` |

- 두 ZIP 모두 서명 검증에 성공했습니다. 안에 든 영수증의 날짜 한 곳을 바꾸자 실패했습니다.
- 도구 이름을 놓치는 일이 있어 지시문을 바꿨습니다. 같은 영수증 15번 중 놓친 횟수는 이전 2번, 이후 0번입니다. 표본이 작아 개선을 확정할 수는 없습니다.
- 첫 재검수에서 모델이 YouTube 규칙을 Suno에 문의하라고 했습니다. 규칙의 주인을 알려 준 뒤에도 8번 중 2번 같은 일이 있어, 플랫폼 규칙일 때는 도구 이름을 모델에 보내지 않습니다. 이미 아는 사실을 묻지 않게 지시문도 고친 뒤 8번 모두 YouTube에 관한 맞는 질문이 나왔습니다.
- 서명 키는 데이터 폴더의 `signing-key.pem`(권한 0600)에만 있습니다. **이 파일을 잃으면 새 키가 만들어져, 이전 ZIP은 새 공개 키로 검증되지 않습니다.**

## MCP와 약관 감시 시험 (2026-12-27)

- 공식 SDK v2(`@modelcontextprotocol/server` 2.6.0, 규격 2026-07-28)를 씁니다. 2025년 규격 클라이언트도 연결됩니다. 출처: [HTTP 서버 안내](https://ts.sdk.modelcontextprotocol.io/v2/serving/http.md)
- `scripts/e2e-mcp.mjs`: Sprite 안에서 공식 MCP 클라이언트가 실제 서버와 모델로 프로젝트 생성, 자료 추가, 검수, 패키지 요청까지 했습니다. 사람 몫인 확인과 승인은 시험 코드가 REST로 대신했습니다. 외부에서 공개 주소로 연결하는 시험은 공개 뒤에 합니다.
- 같은 시험에서 SAMPLE 약관을 바꾸자 이전 결과가 `needs_review`로, 발급된 패키지가 오래된 것으로 표시됐습니다.
- 공식 페이지 6곳을 Sprite에서 읽었습니다. TikTok은 빈 본문이라 `manual`입니다.
- Automation `check-terms`가 매일 03:00 UTC(한국 정오)에 `scripts/check-terms.sh`를 실행합니다. 수동 실행 1회 성공(exit 0). 예약 시각의 자동 실행은 아직 확인하지 못했습니다.

```powershell
fly sprites automations get -o ORG -s reelproof check-terms
fly sprites automations run -o ORG -s reelproof check-terms
fly sprites automations pause -o ORG -s reelproof check-terms
```

데모용 변경과 복원 (Sprite 안, bash):

```bash
cd /home/sprite/reelproof
DATA_DIR=/home/sprite/reelproof-data node dist/monitor-cli.js --sample change
DATA_DIR=/home/sprite/reelproof-data node dist/monitor-cli.js --sample restore
```

## 공개 준비 (2026-12-27)

**방문자 구분:** 문서상 플랫폼은 외부 요청에 `x-sprite-id`를 넣고, 호출자가 보낸 같은 헤더는 버립니다. 이 헤더가 없으면 로그인한 운영자의 터널로 보고 제한하지 않습니다. 방문자 IP 헤더는 [서비스 문서](https://docs.fly.io/sprites/concepts/services.md)에서 찾지 못했습니다. 그래서 아래처럼 직접 측정해 `fly-client-ip`로 정했습니다. 값이 없으면 모든 외부 방문자가 하루 3건을 함께 씁니다.

**공개 주소 전체 흐름 (2026-12-27, 약 1분 20초 공개한 뒤 비공개로 복귀):** 브라우저 흐름과 외부 MCP 흐름이 모두 통과했습니다. 다시 공개하면 아래 명령으로 확인합니다. 실행할 때마다 하루 3건 중 1건을 씁니다.

```powershell
node scripts/e2e-public.mjs https://<서비스 주소> <영상.mp4>
```

**방문자 구분 측정 (2026-12-27, 두 번에 걸쳐 약 20초 공개한 뒤 비공개로 복귀):**

| 시험 | 결과 |
|---|---|
| 외부 요청의 `x-sprite-id` | 항상 있음. 위조한 값, 빈 값, `Connection` 헤더로 지우기 모두 통하지 않음 |
| `fly-client-ip` | 접속 IP. 호출자가 보낸 값은 플랫폼이 덮어씀 |
| `x-forwarded-for` | 접속 IP가 마지막에 붙고, 위조한 값이 앞에 남음 |
| `x-real-ip`, `cf-connecting-ip` 등 | 위조한 값이 그대로 전달되므로 쓰면 안 됨 |
| 네 번째 등록, 헤더를 위조한 등록 | 429 |
| 다른 네트워크(Sprite 안)에서 등록 | 201 |
| `Connection` 헤더로 `fly-client-ip`를 지운 등록 | 주소 없는 방문자 전체가 나눠 쓰는 3건까지만 됨 |

IPv6 주소는 이 도메인에 없어 시험하지 못했습니다.

**숫자 보기** (Sprite 안, bash): 제목에 `SAMPLE`이 있거나 터널로 만든 프로젝트는 빠집니다. 재사용은 같은 브라우저에서 전에 등록한 적이 있는지로만 세므로, 사람 수가 아니라 횟수입니다.

```bash
cd /home/sprite/reelproof && DATA_DIR=/home/sprite/reelproof-data node dist/stats-cli.js
```

**체크포인트:** 데이터 폴더 전체와 서명 키가 들어갑니다. 외부 자료가 들어온 뒤에 만들면 삭제한 자료가 체크포인트에 남으므로, 공개 전에만 만듭니다. 복원하면 그 뒤의 자료가 사라집니다.

### PLAN.md 14장 완료 정의

| 항목 | 결과 | 근거 |
|---|---|---|
| 규칙별 충족·미충족·검토 필요 테스트 | 통과 | `rules.test.ts`. 선언한 모든 사유가 시험에 나오는지도 검사 |
| 같은 입력과 규칙 버전은 같은 판정 | 통과 | 판정은 시계, 네트워크, 모델을 쓰지 않는 순수 함수 |
| 다른 토큰으로 접근 불가 | 통과 | 모든 프로젝트 경로와 MCP 도구를 시험 |
| 재시작 뒤 작업이 이어지거나 실패 | 통과 | Sprite에서 서버를 강제 종료하는 `e2e.mjs` |
| 삭제하면 DB와 파일이 지워짐 | 통과 | 자동 테스트와 화면에서 확인. Box는 아직 없음 |
| 새 브라우저와 휴대폰 크기 | 통과 | 공개 주소에서 저장 정보와 로그인이 없는 브라우저, 375px로 등록부터 ZIP 발급과 삭제까지 확인 (2026-12-27) |
