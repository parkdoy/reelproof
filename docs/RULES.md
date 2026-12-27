# 규칙과 근거

확인일 2026-12-27, 규칙 묶음 `2026.12.27-2`. 코드에서 쓰는 규칙은 `src/rules/data/*.json`에 있습니다. 아래는 공식 페이지를 요약한 것이며 법률 자문이 아닙니다. 코드로 옮기기 전에 출처를 다시 엽니다.

## 공통

- `commercial=true`이면 도구별 상업 이용 규칙을 적용합니다.
- 요금제와 기간의 근거가 본인 진술뿐이면 `evidence_missing` (`document_required`)입니다.
- 등록되지 않은 도구는 `needs_review` (`unsupported_tool`)입니다.
- 출처 페이지가 바뀌었는데 규칙을 다시 확인하지 않았다면 관련 결과는 `needs_review` (`source_changed`)입니다.
- 위 `COMMON-01`(등록되지 않은 도구)은 공식 출처가 없는 유일한 결과입니다.
- 검수한 항목이 하나도 없으면 전체 상태는 `needs_review`입니다. 비상업 프로젝트는 도구 라이선스를 검수하지 않았다고 따로 표시합니다.
- 사람이 확인하지 않은 증거는 판정에 쓰지 않습니다.
- 날짜는 시간대를 포함해 저장합니다. 시각이 없으면 구독 시작일과 종료일 당일은 `needs_review`입니다. 시간대를 몰라 경계일의 결과가 달라지면 `needs_review`입니다.

## Suno

약관 개정 2026-08-10, 시행 2026-09-03

| ID | 조건 | 상태 |
|---|---|---|
| SUNO-01 | 상업 이용 + 무료 요금제 | `evidence_missing` |
| SUNO-02 | 유료 문서가 없거나, 다운로드일이 구독 기간 밖이거나 근거 없음 | `evidence_missing` (날짜가 경계일이거나 자료가 충돌하면 `needs_review`) |
| SUNO-03 | 구독 기간 밖에서 만든 곡 | `needs_review` (소급 권리가 기본 제공되지 않음). 생성 기록이 없으면 `evidence_missing` |
| SUNO-04 | 다른 사용자의 곡을 리믹스 + 상업 이용 | `evidence_missing` (요금제와 무관하게 비상업). 본인 곡 리믹스는 약관에서 답을 찾지 못해 `needs_review` |
| SUNO-05 | 구독 기간에 생성·다운로드했고 문서가 모두 있음 | `evidence_present` |
| SUNO-06 | 현재 약관 시행일 전에 만든 곡 | `needs_review` |

여러 규칙이 걸리면 `evidence_missing`, `needs_review`, `evidence_present` 순으로 우선합니다. 월별 다운로드 허용량은 확인하지 않으며, 보고서에 그 한계를 적습니다. 구독이 끝나도 구독 중 받은 다운로드 권리는 유지된다고 약관에 적혀 있습니다.

출처: [약관](https://suno.com/terms) · [유료 권리](https://help.suno.com/en/articles/9601665) · [구독 전 곡](https://help.suno.com/en/articles/2425729) · [무료 권리](https://help.suno.com/en/articles/9601601)

## ElevenLabs

약관 수정 2026-10-09 (EEA 외 버전)

| ID | 조건 | 상태 |
|---|---|---|
| ELEVEN-01 | 상업 이용 + 무료 요금제, 또는 유료 구독이 끝난 뒤 생성 | `evidence_missing` |
| ELEVEN-02 | 유료 기간에 생성했고 문서가 있음 | `evidence_present` |
| ELEVEN-03 | 무료 때 생성한 뒤 유료로 전환 | `needs_review` (약관에서 답을 찾지 못함) |
| ELEVEN-04 | 사용자가 EEA·스위스·영국 거주 | `needs_review` (별도 약관을 확인하지 않음) |
| ELEVEN-05 | ElevenLabs로 만든 음악 | `needs_review` ([가격표](https://elevenlabs.io/pricing)가 음악의 상업 이용을 따로 구분하며, 조건은 확인하지 않음) |

무료 요금제의 출처 표기 의무는 도움말 접근이 거부되어 확인하지 못했습니다. 출처: [이용약관](https://elevenlabs.io/terms-of-use) 1(c), 4(c)

## Runway

약관 수정 2026-10-23

| ID | 조건 | 상태 |
|---|---|---|
| RUNWAY-01 | 생성 기록 문서가 있음 | `evidence_present` |
| RUNWAY-02 | 생성 기록 문서가 없음 | `evidence_missing` |

약관은 결과물의 상업 이용을 제한하지 않는다고 하며, 무료·유료를 구분하는 내용은 찾지 못했습니다. 약관의 다른 조건 준수가 전제입니다. 출처: [이용약관](https://runway.com/terms-of-use) 4.4

## YouTube

| ID | 조건 | 결과 |
|---|---|---|
| YT-01 | 실제처럼 보이는 AI 생성·변형 장면이나 인물 | 표시 필요 |
| YT-02 | AI 음악이 영상의 중심 | 표시 필요. 배경 음악은 표시 예시에 `AI generated music`이 조건 없이 있어 `needs_review` |
| YT-03 | 명백히 비현실적, 단순 보정, 본인 목소리를 복제한 보이스오버나 더빙, 자막 제작 | 표시 의무 예외 |

표시 필요 항목은 업로드 화면의 `AI use` 설정 캡처가 있으면 `evidence_present`, 없으면 `evidence_missing`입니다. 업로드 전에는 "업로드할 때 설정" 할 일로 보고서에 남깁니다. 현실적인지 불명확하면 `needs_review`입니다. 지속적으로 표시하지 않으면 라벨 부착, 삭제, 수익화 프로그램 정지가 있을 수 있습니다.

출처: [YouTube 도움말](https://support.google.com/youtube/answer/14328491) · 페이지 수정일은 확인하지 못함

## TikTok

| ID | 조건 | 결과 |
|---|---|---|
| TT-01 | 현실적인 이미지·음성·영상이 든 AI 콘텐츠 | 라벨 필요 |
| TT-02 | 전부 AI로 만들었거나 크게 변형했지만 현실적이지 않음 | 라벨 권장 (상태에 영향 없음) |
| TT-03 | 18세 미만의 모습, 허가 없는 일반 성인의 모습, 맥락을 속인 공인 | `needs_review` + 게시 금지 가능성 경고 |

TT-01의 근거는 라벨 설정 캡처, 또는 영상·설명에 넣은 AI 생성 문구입니다. 변형하지 않은 콘텐츠에 AI 라벨을 붙이는 것도 약관 위반이 될 수 있어 무조건 붙이라고 권하지 않습니다.

출처: [TikTok 지원](https://www.tiktok.com/support/faq_detail?id=7636670084747893268) · 스크립트로 표시되는 페이지라 단순 요청으로 읽히지 않습니다. 자동 감시 대신 `수동 확인 필요`로 둡니다. 페이지 수정일은 확인하지 못했습니다.

## 약관 감시

1. 등록된 공식 URL만 하루 한 번 엽니다.
2. 메뉴, 날짜 표시처럼 자주 바뀌는 부분을 뺀 본문으로 해시를 만듭니다.
3. 달라지면 `changed`로 표시하고 관련 결과와 패키지에 확인 필요 표시를 붙입니다.
4. 바뀐 문장은 운영자가 볼 수 있게 남깁니다. AI 요약은 넣지 않았습니다. 규칙은 사람이 확인하고 새 버전으로 배포합니다.
5. 403, 빈 본문, 급격히 짧아진 본문은 "변경 없음"이 아니라 `check_failed`입니다. 이미 발견한 변경은 읽기에 실패해도 지우지 않습니다. 3일 넘게 읽지 못하면 `not_checked`입니다.
6. 비교 기준은 `src/rules/data/sources.json`에 있는, 규칙을 마지막으로 확인했을 때의 본문 해시입니다. ElevenLabs 요금 페이지처럼 할인 문구가 섞인 곳은 규칙과 무관한 변경도 표시될 수 있습니다.
7. `SAMPLE Music`은 데모용 가상 도구입니다. 약관 변경 재현은 이 도구의 `/sample/terms` 페이지에서만 합니다.

**변경이 표시됐을 때:** 바뀐 문장과 공식 페이지를 읽고 규칙을 고칩니다. 규칙과 `RULE_SET_VERSION`, `checked_at`을 갱신하고, Sprite에서 `node dist/monitor-cli.js --hashes`가 출력한 해시와 길이를 `sources.json`에 넣어 함께 배포합니다.
