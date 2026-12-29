import { Module } from '@nestjs/common';

import { ConnectProfilesService } from './connect-profiles.service';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

@Module({
  controllers: [UsersController],
  providers: [UsersService, ConnectProfilesService],
  exports: [UsersService],
})
export class UsersModule {}
