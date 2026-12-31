# 애딘 키트 플러그인(테스트용)

애딘 키트의 개발 중인 플러그인을 확인하는 마켓플레이스입니다. 테스트를 맡은 NHN AD 구성원만 설치합니다. 테스트 서버에 연결하며, 여기에 저장한 내용은 운영 서버에 반영되지 않고 예고 없이 지워질 수 있습니다. 회사 메일로 로그인하기 전에는 플러그인의 어떤 기능도 동작하지 않습니다.

이 저장소는 자동으로 복사됩니다. 여기에 직접 수정하거나 이슈를 남기지 않습니다.

## 설치 방법

배포판 "adin-kit"이 설치되어 있으면 테스트하는 동안 끕니다. 둘 다 켜 두면 같은 요청에 어느 플러그인의 스킬이 실행될지 알 수 없습니다.

### Claude Code

```sh
claude plugin disable adin-kit@adin        # 배포판을 설치한 경우
claude plugin marketplace add ADIN-KIT/plugin-test
claude plugin install adin-kit-test@adin-test
```

테스트를 마치면 `claude plugin disable adin-kit-test@adin-test`와 `claude plugin enable adin-kit@adin`으로 되돌립니다.

### Claude 데스크톱 앱의 Cowork

1. Customize > Plugins에서 배포판 "adin-kit"을 끕니다(설치한 경우).
2. Discover에서 Add > Add marketplace를 누르고 `ADIN-KIT/plugin-test`를 입력합니다.
3. 마켓플레이스 목록의 "adin-kit-test"를 설치합니다.
4. 설치한 플러그인을 열어 "설정" 탭에서 두레이 개인 토큰을 입력합니다(선택). 토큰은 두레이 웹의 설정 > 보안 > 개인 액세스 토큰(API) > 토큰 발급에서 만듭니다. 서버 주소는 비워 둡니다. 저장한 값은 새 대화부터 적용됩니다.

## 업데이트

Claude Code는 `claude plugin marketplace update adin-test`, Cowork는 마켓플레이스의 "Check for updates"로 받습니다.

## 로그인

배포판과 로그인이 분리되어 있어 테스트용에서 한 번 더 로그인해야 합니다. 로그인 링크를 열어 코드가 같은지 확인하고 회사 메일로 인증합니다.

배포판에 로그인돼 있으면 테스트용은 쉽니다. 두 플러그인을 함께 켜면 어느 쪽이 실행될지 알 수 없기 때문입니다. 테스트용을 쓰려면 배포판에서 로그아웃합니다. 로그아웃하면 바로 다시 동작합니다.
