import { Controller, Post, Body, BadRequestException, HttpCode, HttpStatus } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiTags, ApiOperation, ApiBody, ApiResponse } from '@nestjs/swagger';
import { EmailService } from './email.service';
import { Public } from '../auth/public.decorator';
import { normalizeEmail } from '../common/normalize-email';
import {
  OTP_DELIVERY_DELAYED_MESSAGE,
  OTP_DELIVERY_FAILED_CODE,
  OTP_DELIVERY_FAILED_MESSAGE,
} from './otp-delivery.exception';

/**
 * 회원가입·비밀번호 재설정 플로우에서 쓰이므로 전부 인증 없이 호출 가능.
 */
@ApiTags('email')
@Public()
@Controller('email')
export class EmailController {
  constructor(private readonly emailService: EmailService) {}

  @ApiOperation({ summary: '이메일로 OTP 인증번호 발송' })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['email'],
      properties: {
        email: { type: 'string', example: 'user@example.com' },
        purpose: { type: 'string', enum: ['signup', 'reset'], example: 'signup' },
      },
    },
  })
  @ApiResponse({
    status: 201,
    description:
      '발송 접수. Resend 응답이 8초를 넘으면 `delivery: "delayed"`와 지연 안내 문구를 함께 돌려준다(행 유지, #247).',
    schema: {
      example: { success: true, delivery: 'delayed', message: OTP_DELIVERY_DELAYED_MESSAGE },
    },
  })
  @ApiResponse({ status: 429, description: '이메일별 60초 쿨다운 또는 IP 제한' })
  @ApiResponse({
    status: 503,
    description:
      '운영 환경에서 Resend가 오류를 돌려주거나 예외가 남(#247). signup·reset 응답이 같다. 바로 다시 요청할 수 있다.',
    schema: {
      example: {
        statusCode: 503,
        error: 'Service Unavailable',
        code: OTP_DELIVERY_FAILED_CODE,
        message: OTP_DELIVERY_FAILED_MESSAGE,
      },
    },
  })
  // OTP 폭탄 방지: IP당 60초 3회 + 1시간 10회. (이메일별 쿨다운은 service에서 추가 방어)
  @Throttle({
    default: { limit: 3, ttl: 60_000 },
    long: { limit: 10, ttl: 3_600_000 },
  })
  @Post('send-otp')
  async sendOtp(@Body() body: { email: string; purpose?: 'signup' | 'reset' }) {
    if (!body?.email) {
      throw new BadRequestException('이메일이 필요합니다.');
    }
    const purpose = body.purpose === 'reset' ? 'reset' : 'signup';
    // 운영 취급 환경의 발송 실패는 서비스가 503(OtpDeliveryFailedException)을 던진다 (#247).
    const result = await this.emailService.sendOtp(normalizeEmail(body.email), purpose);
    if (result.delivery === 'delayed') {
      return { success: true, delivery: 'delayed', message: OTP_DELIVERY_DELAYED_MESSAGE };
    }
    return { success: true, message: '인증번호가 발송되었습니다.' };
  }

  @ApiOperation({ summary: 'OTP 인증번호 검증' })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['email', 'code'],
      properties: {
        email: { type: 'string', example: 'user@example.com' },
        code: { type: 'string', example: '123456' },
      },
    },
  })
  // 6자리 코드 무차별 대입 방지: IP당 60초 5회.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('verify-otp')
  @HttpCode(HttpStatus.OK)
  async verifyOtp(@Body() body: { email: string; code: string }) {
    const { email, code } = body;
    if (!email || !code) {
      throw new BadRequestException('이메일과 인증번호가 필요합니다.');
    }
    const isValid = await this.emailService.verifyOtp(normalizeEmail(email), code);
    if (!isValid) {
      throw new BadRequestException('인증번호가 일치하지 않거나 만료되었습니다.');
    }
    return { success: true, message: '인증이 완료되었습니다.' };
  }
}
