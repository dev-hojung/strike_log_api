import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { GroupsService } from './groups.service';
import { GroupsController } from './groups.controller';
import { TrialReminderService } from './trial-reminder.service';
import { CreationRequestReminderService } from './creation-request-reminder.service';
import { ClubEventReminderService } from './club-event-reminder.service';
import { ClubEventsService } from './club-events.service';
import { Group } from './entities/group.entity';
import { GroupMember } from './entities/group-member.entity';
import { GroupJoinRequest } from './entities/group-join-request.entity';
import { GroupCreationRequest } from './entities/group-creation-request.entity';
import { GroupAnnouncement } from './entities/group-announcement.entity';
import { ClubEvent } from './entities/club-event.entity';
import { ClubEventParticipant } from './entities/club-event-participant.entity';
import { Game } from '../games/entities/game.entity';
import { NotificationsModule } from '../notifications/notifications.module';
import { BadgesModule } from '../badges/badges.module';
import { UsersModule } from '../users/users.module';
import { ClubAccessGuard } from '../auth/club-access.guard';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Group,
      GroupMember,
      GroupJoinRequest,
      GroupCreationRequest,
      GroupAnnouncement,
      ClubEvent,
      ClubEventParticipant,
      Game,
    ]),
    NotificationsModule,
    BadgesModule,
    forwardRef(() => UsersModule),
  ],
  controllers: [GroupsController],
  providers: [
    GroupsService,
    TrialReminderService,
    CreationRequestReminderService,
    ClubEventReminderService,
    ClubEventsService,
    ClubAccessGuard,
  ],
  // 예약 작업 3개는 ScheduledJobsModule(#564)이 실행하므로 export.
  exports: [
    GroupsService,
    TrialReminderService,
    CreationRequestReminderService,
    ClubEventReminderService,
  ],
})
export class GroupsModule {}
