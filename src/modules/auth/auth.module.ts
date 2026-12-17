import { Module } from '@nestjs/common';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { AccountService } from './account.service.js';
import { ParentCodeController } from './parent-code.controller.js';
import { ParentCodeService } from './parent-code.service.js';

@Module({
  controllers: [AuthController, ParentCodeController],
  providers: [AuthService, AccountService, ParentCodeService],
  exports: [AuthService, AccountService],
})
export class AuthModule {}
