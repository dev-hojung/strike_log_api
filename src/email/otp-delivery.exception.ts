import { ServiceUnavailableException } from '@nestjs/common';

/** OTP 메일 발송 실패 응답 코드 (#247). 앱·QA가 문구 대신 이 값으로 구분할 수 있다. */
export const OTP_DELIVERY_FAILED_CODE = 'OTP_DELIVERY_FAILED';

/**
 * OTP 메일 발송 실패 문구 (#247 D3). 앱은 5xx에서 서버 message를 그대로 보여 주므로
 * 사용자가 읽을 문장으로 쓴다. Resend 오류 원문은 넣지 않는다.
 * signup·reset 공통이라 응답만으로 계정 존재 여부를 알 수 없다(D8).
 */
export const OTP_DELIVERY_FAILED_MESSAGE =
  '인증 메일을 보내지 못했어요. 잠시 후 다시 시도해 주세요.';

/** Resend 응답이 서버 시간 제한을 넘었을 때의 성공 호환 응답 문구 (#247 D6). */
export const OTP_DELIVERY_DELAYED_MESSAGE =
  '메일 발송이 지연되고 있어요. 잠시 후 메일함을 확인해 주세요.';

/**
 * 운영 취급 환경에서 Resend가 오류를 돌려주거나 예외가 났을 때 던진다 (#247).
 *
 * EmailService가 purpose·오류 이름이 담긴 Discord 알림을 이미 보냈으므로
 * `alreadyNotified`로 AllExceptionsFilter의 일반 5xx 알림을 생략하게 한다(중복 방지).
 */
export class OtpDeliveryFailedException extends ServiceUnavailableException {
  readonly alreadyNotified = true;

  constructor() {
    super({
      statusCode: 503,
      error: 'Service Unavailable',
      code: OTP_DELIVERY_FAILED_CODE,
      message: OTP_DELIVERY_FAILED_MESSAGE,
    });
  }
}
