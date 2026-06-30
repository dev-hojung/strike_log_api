import { ApiPropertyOptional } from '@nestjs/swagger';
import { ClubEventStatus } from '../entities/club-event.entity';

export class UpdateClubEventDto {
  @ApiPropertyOptional({ example: '7월 1주차 정모', maxLength: 100 })
  name?: string;

  @ApiPropertyOptional({ example: '2026-07-12', description: 'YYYY-MM-DD' })
  event_date?: string;

  @ApiPropertyOptional({ enum: ClubEventStatus })
  status?: ClubEventStatus;

  @ApiPropertyOptional({ example: 4 })
  game_target?: number;
}
