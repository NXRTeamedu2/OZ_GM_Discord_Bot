# 업무 보고 봇

디스코드 버튼으로 업무 보고, 마감 보고, 불참 보고를 받습니다. 보고는 지정한 채널에 올라가고, 수강생 기록은 SQLite에 먼저 저장됩니다. 대시보드, 보고로그, 업무불참은 구글 시트에 모아서 씁니다.

저장소는 https://github.com/NXRTeamedu2/OZ_GM_Discord_Bot 입니다.

## 사용법

1. `/pannel`로 올린 버튼에서 보고 양식을 엽니다.
2. 닉네임은 `송준호_...` 형식이고, 언더바부터 뒤는 버립니다.
3. 직무는 `러닝헬퍼 - 리뷰어`처럼 역할 이름에서 `러닝헬퍼 - ` 뒤를 읽습니다.
4. 같은 직무와 회차에 같은 이름이 한 명이면 닉네임은 `송준호`입니다. 두 명부터 `송준호A`, `송준호B`가 붙습니다.
5. 그 닉네임과 직무 안에서, 지금 명단에 있는 회차 중 숫자가 가장 큰 줄을 찾습니다.
6. 보고 내용은 SQLite의 근무로그에 저장됩니다. 마감 보고가 있으면 그날 출근과 퇴근을 합산합니다.
7. 대시보드는 시트 1행 헤더 이름에 맞춰 씁니다. 기본 열은 직무, 이름, 현재 상태, 출근시간, 퇴근시간, 판정 시각, 정정 여부, 불참 여부입니다. `합산시간`, `금주 근무시간`, `회차` 헤더가 있으면 그 칸도 씁니다.
8. 시트 기록은 최대 1분 뒤에 반영됩니다. 바로 쓰려면 `/flush`를 실행합니다.

`리뷰어`만 마감 때 작업 시트를 확인합니다. 이 목록은 `config/roles.json`에 있고, 바꾼 뒤에는 봇을 재시작합니다.

## 명령어

| 명령 | 하는 일 |
| --- | --- |
| `/reload` | 명단을 다시 읽어 대시보드를 갱신합니다. |
| `/flush` | 모아 둔 기록을 시트에 바로 씁니다. |
| `/settings` | 이 서버의 시트와 채널 설정을 보여 줍니다. |
| `/table` | 이 서버 DB의 `person`, `work_log`, `work_hours`를 조회합니다. |
| `/pannel` | 현재 채널에 보고 버튼을 올립니다. 철자는 `pannel`입니다. |
| `/setsheet` | 대시보드, 보고로그, 업무불참, 명단, 리뷰어 작업 시트를 저장합니다. |
| `/setroster` | 명단에서 이름, 직무, 근무상태, 회차, 전화번호 열을 저장합니다. |
| `/setchannel` | 현재 채널을 Daily, Close, Absent 결과 채널로 저장합니다. |

`/table`의 `query`는 비우면 전체입니다. 쉼표와 `그리고`는 둘 다 맞는 줄이고, `또는`은 하나만 맞아도 됩니다. `AND`, `OR`와 영어 열 이름도 됩니다.

```text
/table name:person query:(닉네임=송준호 또는 닉네임=송준호B) 그리고 회차=1기
```

## 준비

Node.js 20 이상이 필요합니다. SQLite는 `sql.js`로 포함되어 있어서 따로 설치하지 않습니다.

1. https://discord.com/developers/applications 에서 봇을 만듭니다.
2. 토큰은 `.env`의 `DISCORD_TOKEN`에 넣고, Application ID는 `DISCORD_CLIENT_ID`에 넣습니다. 토큰은 채팅에 붙이지 않습니다.
3. Privileged Gateway Intents는 끕니다.
4. 초대할 때 scope는 `bot`, `applications.commands`이고, 권한은 채널 보기, 메시지 보내기, 링크 첨부, 메시지 기록 보기입니다.
5. Google Sheets API를 켠 서비스 계정 JSON을 `secrets/service-account.json`에 둡니다.
6. `.env`의 `GOOGLE_SERVICE_ACCOUNT_PATH`는 `./secrets/service-account.json`입니다.

`.env`, `secrets/`, `data/`는 git에 올리지 않습니다.

## 실행

```bash
npm ci
npm run check
npm start
```

서버별 시트와 채널은 처음에는 비어 있습니다. 디스코드에서 채널 관리 권한이 있는 계정으로 설정합니다. 순서는 [SETUP.md](SETUP.md)에 있습니다.
