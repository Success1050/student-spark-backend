import { Module } from '@nestjs/common';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { AccountService } from './account.service.js';

@Module({
  controllers: [AuthController],
  providers: [AuthService, AccountService],
  exports: [AuthService, AccountService],
})
export class AuthModule {}
