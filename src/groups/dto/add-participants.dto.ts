import { ApiProperty } from '@nestjs/swagger';

export class AddParticipantsDto {
  @ApiProperty({ type: [String], description: '추가할 참가자 user_id 배열' })
  userIds: string[];
}
