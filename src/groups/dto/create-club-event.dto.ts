import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CreateClubEventDto {
  @ApiProperty({ example: '6월 4주차 정모', maxLength: 100 })
  name: string;

  @ApiProperty({ example: '2026-07-05 19:00:00', description: 'YYYY-MM-DD HH:mm:ss (나이브 로컬 datetime)' })
  event_date: string;

  @ApiPropertyOptional({ example: 3, description: '목표 게임 수' })
  game_target?: number;

  @ApiPropertyOptional({ type: [String], description: '초기 참가자 user_id 배열' })
  participantUserIds?: string[];
}
