import { ApiProperty } from '@nestjs/swagger';
import { LaneMode } from '../entities/club-event.entity';

export class AssignLanesDto {
  @ApiProperty({ enum: LaneMode, description: '배치 방식: random | balanced | team' })
  mode: LaneMode;

  @ApiProperty({ example: 4, description: '레인 수' })
  laneCount: number;
}
