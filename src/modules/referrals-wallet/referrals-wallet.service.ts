import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import axios from 'axios';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../database/prisma.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import {
  ProcessWithdrawalStatusDto,
  ResolveAccountDto,
  SaveBankAccountDto,
  SimulateReferralRewardDto,
  WithdrawalRequestDto,
} from './dto/referrals-wallet.dto.js';

export interface BankItem {
  id?: number | string;
  name: string;
  code: string;
  slug?: string;
}

const FALLBACK_NIGERIAN_BANKS: BankItem[] = [
  { name: 'Access Bank', code: '044', slug: 'access-bank' },
  { name: 'Guaranty Trust Bank (GTBank)', code: '058', slug: 'gtbank' },
  { name: 'Zenith Bank', code: '057', slug: 'zenith-bank' },
  { name: 'First Bank of Nigeria', code: '011', slug: 'first-bank' },
  { name: 'United Bank for Africa (UBA)', code: '033', slug: 'uba' },
  { name: 'Kuda Microfinance Bank', code: '50211', slug: 'kuda-bank' },
  { name: 'OPay Digital Services', code: '999992', slug: 'opay' },
  { name: 'PalmPay', code: '999991', slug: 'palmpay' },
  { name: 'Moniepoint Microfinance Bank', code: '50515', slug: 'moniepoint' },
  { name: 'Fidelity Bank', code: '070', slug: 'fidelity-bank' },
  { name: 'First City Monument Bank (FCMB)', code: '214', slug: 'fcmb' },
  { name: 'Stanbic IBTC Bank', code: '039', slug: 'stanbic-ibtc' },
  { name: 'Sterling Bank', code: '232', slug: 'sterling-bank' },
  { name: 'Union Bank of Nigeria', code: '032', slug: 'union-bank' },
  { name: 'Wema Bank (ALAT)', code: '035', slug: 'wema-bank' },
  { name: 'Polaris Bank', code: '076', slug: 'polaris-bank' },
  { name: 'Keystone Bank', code: '082', slug: 'keystone-bank' },
  { name: 'Jaiz Bank', code: '301', slug: 'jaiz-bank' },
  { name: 'Taj Bank', code: '302', slug: 'taj-bank' },
  { name: 'VFD Microfinance Bank', code: '566', slug: 'vfd' },
];

/**
 * StudentSpark 2.0 Viral Referral & Cash-Back Engine + Unified Wallet Ledger
 * Handles referral attribution (20% student sub commission, 10% school onboarding bounty),
 * Paystack NUBAN bank account verification, withdrawal requests, and 3-channel payout alerts.
 */
@Injectable()
export class ReferralsWalletService {
  private readonly logger = new Logger(ReferralsWalletService.name);
  private cachedBanks: BankItem[] | null = null;
  private lastBanksFetch = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  private getPaystackSecret(): string | null {
    const secret = process.env.PAYSTACK_SECRET_KEY?.trim();
    if (
      !secret ||
      secret.includes('placeholder') ||
      secret.includes('sample')
    ) {
      return null;
    }
    return secret;
  }

  private isPaystackLiveMode(): boolean {
    const secret = this.getPaystackSecret();
    return Boolean(
      secret?.startsWith('sk_live_') || process.env.NODE_ENV === 'production',
    );
  }

  /**
   * Registers (or updates) a Paystack NUBAN Transfer Recipient so future withdrawals
   * can be settled via the Paystack Transfers API.
   */
  async createOrUpdatePaystackRecipient(params: {
    accountName: string;
    accountNumber: string;
    bankCode: string;
    description?: string;
  }): Promise<{ recipientCode: string; isSimulated: boolean }> {
    const cleanAccount = params.accountNumber.replace(/\D/g, '');
    const cleanBank = params.bankCode.trim();
    const cleanName = params.accountName.trim() || 'StudentSpark User';
    const fallbackCode = `RCP_TEST_${cleanBank}_${cleanAccount.slice(-4)}`;

    const paystackSecret = this.getPaystackSecret();
    if (!paystackSecret) {
      if (this.isPaystackLiveMode()) {
        throw new BadRequestException('Paystack secret key is not configured');
      }
      return { recipientCode: fallbackCode, isSimulated: true };
    }

    try {
      const response = await axios.post(
        'https://api.paystack.co/transferrecipient',
        {
          type: 'nuban',
          name: cleanName,
          account_number: cleanAccount,
          bank_code: cleanBank,
          currency: 'NGN',
          description:
            params.description || `StudentSpark Payout Recipient (${cleanName})`,
        },
        {
          headers: {
            Authorization: `Bearer ${paystackSecret}`,
            'Content-Type': 'application/json',
          },
          timeout: 10000,
        },
      );

      const recipientCode = response.data?.data?.recipient_code;
      if (response.data?.status && recipientCode) {
        return { recipientCode, isSimulated: false };
      }

      const msg =
        response.data?.message || 'Paystack did not return a recipient_code';
      if (this.isPaystackLiveMode()) {
        throw new BadRequestException(msg);
      }
      this.logger.warn(`Paystack transferrecipient fallback (${msg})`);
      return { recipientCode: fallbackCode, isSimulated: true };
    } catch (err: any) {
      if (err instanceof BadRequestException) throw err;
      const errMsg =
        err?.response?.data?.message ||
        err?.message ||
        'Failed to create Paystack transfer recipient';
      if (this.isPaystackLiveMode()) {
        throw new BadRequestException(errMsg);
      }
      this.logger.warn(
        `Paystack transferrecipient simulated in non-live mode: ${errMsg}`,
      );
      return { recipientCode: fallbackCode, isSimulated: true };
    }
  }

  /**
   * Verifies a Nigerian NUBAN account, creates a Paystack Transfer Recipient, and saves both on the user's Wallet.
   */
  async saveBankAccountAndRecipient(userId: string, dto: SaveBankAccountDto) {
    if (!userId) {
      throw new BadRequestException('Authenticated user ID is required');
    }

    const cleanAccount = dto.accountNumber?.replace(/\D/g, '') || '';
    const cleanBankCode = dto.bankCode?.trim();
    const cleanBankName = dto.bankName?.trim();

    if (cleanAccount.length !== 10 || !cleanBankCode || !cleanBankName) {
      throw new BadRequestException(
        'Valid 10-digit NUBAN account number, bank code, and bank name are required',
      );
    }

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User not found');
    }

    let resolvedName = dto.accountName?.trim();
    if (!resolvedName) {
      try {
        const resolved = await this.resolveBankAccount({
          accountNumber: cleanAccount,
          bankCode: cleanBankCode,
        });
        if (resolved?.accountName) {
          resolvedName = resolved.accountName;
        }
      } catch (err) {
        if (this.isPaystackLiveMode()) {
          throw err;
        }
      }
    }

    const finalAccountName =
      resolvedName || user.fullName || user.username || 'StudentSpark User';

    const { recipientCode, isSimulated } =
      await this.createOrUpdatePaystackRecipient({
        accountName: finalAccountName,
        accountNumber: cleanAccount,
        bankCode: cleanBankCode,
        description: `StudentSpark Wallet Payout for ${finalAccountName}`,
      });

    const wallet = await this.prisma.wallet.upsert({
      where: { userId },
      create: {
        userId,
        bankCode: cleanBankCode,
        bankName: cleanBankName,
        accountNumber: cleanAccount,
        accountName: finalAccountName,
        paystackRecipientCode: recipientCode,
      },
      update: {
        bankCode: cleanBankCode,
        bankName: cleanBankName,
        accountNumber: cleanAccount,
        accountName: finalAccountName,
        paystackRecipientCode: recipientCode,
      },
    });

    return {
      success: true,
      bankName: wallet.bankName,
      bankCode: wallet.bankCode,
      accountNumber: wallet.accountNumber,
      accountName: wallet.accountName,
      paystackRecipientCode: wallet.paystackRecipientCode,
      isSimulated,
    };
  }

  private maskEmail(email?: string | null): string {
    if (!email) return 'Anonymous';
    const [name, domain] = email.split('@');
    if (!domain) return email;
    const maskedName =
      name.length > 2
        ? `${name.slice(0, 2)}${'*'.repeat(Math.max(1, name.length - 2))}`
        : `${name}*`;
    return `${maskedName}@${domain}`;
  }

  private async getOrCreatePlatformConfig() {
    let config = await this.prisma.platformConfig.findUnique({
      where: { key: 'GLOBAL' },
    });
    if (!config) {
      config = await this.prisma.platformConfig
        .create({
          data: {
            key: 'GLOBAL',
            studentReferralCommissionPercent: 20.0,
            schoolReferralBountyPercent: 10.0,
            marketplacePlatformPercent: 20.0,
            minimumWithdrawalKobo: 100000, // ₦1,000
          },
        })
        .catch(() => null);
    }
    return config;
  }

  /**
   * Retrieves the comprehensive wallet overview and referral statistics for a user.
   */
  async getWalletOverview(userId: string) {
    if (!userId) {
      throw new BadRequestException('User ID is required');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        fullName: true,
        referralCode: true,
      },
    });

    if (!user) {
      throw new NotFoundException(`User with ID ${userId} not found`);
    }

    let referralCode = user.referralCode;
    if (!referralCode) {
      referralCode = `SPARK-${randomUUID().slice(0, 6).toUpperCase()}`;
      await this.prisma.user.update({
        where: { id: userId },
        data: { referralCode },
      });
    }

    const wallet = await this.prisma.wallet.upsert({
      where: { userId },
      update: {},
      create: {
        userId,
        availableBalanceKobo: 0,
        pendingBalanceKobo: 0,
        totalWithdrawnKobo: 0,
      },
    });

    const config = await this.getOrCreatePlatformConfig();
    const commissionPercent = config?.studentReferralCommissionPercent ?? 20.0;
    const minimumWithdrawalKobo = config?.minimumWithdrawalKobo ?? 100000;

    const totalReferrals = await this.prisma.referral.count({
      where: { referrerId: userId },
    });

    const rewardedReferrals = await this.prisma.referral.count({
      where: { referrerId: userId, hasRewarded: true },
    });

    const totalEarnedKobo =
      wallet.availableBalanceKobo +
      wallet.totalWithdrawnKobo +
      wallet.pendingBalanceKobo;

    const shareMessage = `Join me on the StudentSpark mobile app! Download the app, tap Create Account, and enter my referral code: *${referralCode}* to get started.`;

    return {
      userId,
      referralCode,
      shareMessage,
      availableBalanceKobo: wallet.availableBalanceKobo,
      pendingBalanceKobo: wallet.pendingBalanceKobo,
      totalWithdrawnKobo: wallet.totalWithdrawnKobo,
      totalEarnedKobo,
      commissionPercent,
      minimumWithdrawalKobo,
      totalReferrals,
      rewardedReferrals,
      savedBankDetails: {
        bankName: wallet.bankName,
        bankCode: wallet.bankCode,
        accountNumber: wallet.accountNumber,
        accountName: wallet.accountName,
        paystackRecipientCode: wallet.paystackRecipientCode,
      },
    };
  }

  /**
   * Returns transaction ledger history and withdrawal requests for the user's wallet.
   */
  async getLedgerHistory(userId: string) {
    if (!userId) {
      throw new BadRequestException('User ID is required');
    }

    const wallet = await this.prisma.wallet.findUnique({
      where: { userId },
    });

    if (!wallet) {
      return {
        transactions: [],
        withdrawals: [],
      };
    }

    const [transactions, withdrawals] = await Promise.all([
      this.prisma.walletTransaction.findMany({
        where: { walletId: wallet.id },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
      this.prisma.withdrawalRequest.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: 30,
      }),
    ]);

    return {
      transactions,
      withdrawals,
    };
  }

  /**
   * Returns list of students referred by this user.
   */
  async getReferredUsers(userId: string) {
    if (!userId) {
      throw new BadRequestException('User ID is required');
    }

    const referrals = await this.prisma.referral.findMany({
      where: { referrerId: userId },
      include: {
        referredUser: {
          select: {
            id: true,
            fullName: true,
            username: true,
            email: true,
            avatarUrl: true,
            plan: true,
            createdAt: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    return referrals.map((ref) => ({
      id: ref.id,
      referredUserId: ref.referredUserId,
      name:
        ref.referredUser.fullName ||
        ref.referredUser.username ||
        'StudentSpark Scholar',
      emailMasked: this.maskEmail(ref.referredUser.email),
      avatarUrl: ref.referredUser.avatarUrl || null,
      plan: ref.referredUser.plan,
      commissionEarnedKobo: ref.commissionEarnedKobo,
      hasRewarded: ref.hasRewarded,
      joinedAt: ref.createdAt,
    }));
  }

  /**
   * Returns the list of Nigerian commercial & microfinance banks for Paystack NUBAN transfers.
   */
  async getBankList(): Promise<BankItem[]> {
    const ONE_HOUR = 60 * 60 * 1000;
    if (this.cachedBanks && Date.now() - this.lastBanksFetch < ONE_HOUR) {
      return this.cachedBanks;
    }

    const paystackSecret = process.env.PAYSTACK_SECRET_KEY;
    if (paystackSecret) {
      try {
        const response = await axios.get(
          'https://api.paystack.co/bank?country=nigeria&perPage=100',
          {
            headers: {
              Authorization: `Bearer ${paystackSecret}`,
              'Content-Type': 'application/json',
            },
            timeout: 7000,
          },
        );

        if (response.data?.status && Array.isArray(response.data?.data)) {
          const banks: BankItem[] = response.data.data.map((b: any) => ({
            id: b.id,
            name: b.name,
            code: b.code,
            slug: b.slug,
          }));
          this.cachedBanks = banks;
          this.lastBanksFetch = Date.now();
          return banks;
        }
      } catch (err: any) {
        this.logger.warn(
          `Failed to fetch live banks from Paystack: ${err.message}. Using built-in fallback banks.`,
        );
      }
    }

    this.cachedBanks = FALLBACK_NIGERIAN_BANKS;
    this.lastBanksFetch = Date.now();
    return FALLBACK_NIGERIAN_BANKS;
  }

  /**
   * Resolves a Nigerian 10-digit NUBAN account number against a specific bank code using Paystack.
   */
  async resolveBankAccount(dto: ResolveAccountDto) {
    const { accountNumber, bankCode } = dto;
    const cleanAccount = accountNumber?.trim();
    const cleanBank = bankCode?.trim();

    if (!cleanAccount || cleanAccount.length !== 10 || !/^\d{10}$/.test(cleanAccount)) {
      throw new BadRequestException('A valid 10-digit Nigerian NUBAN account number is required');
    }

    if (!cleanBank) {
      throw new BadRequestException('Bank code is required');
    }

    const paystackSecret = process.env.PAYSTACK_SECRET_KEY;
    if (paystackSecret) {
      try {
        const response = await axios.get(
          `https://api.paystack.co/bank/resolve?account_number=${cleanAccount}&bank_code=${cleanBank}`,
          {
            headers: {
              Authorization: `Bearer ${paystackSecret}`,
              'Content-Type': 'application/json',
            },
            timeout: 8000,
          },
        );

        if (response.data?.status && response.data?.data) {
          return {
            accountNumber: cleanAccount,
            accountName: response.data.data.account_name,
            bankId: response.data.data.bank_id,
            bankCode: cleanBank,
          };
        }
      } catch (err: any) {
        this.logger.warn(
          `Paystack account resolution failed: ${err?.response?.data?.message || err.message}`,
        );
        // If Paystack reports invalid account, rethrow
        if (err?.response?.data?.message) {
          throw new BadRequestException(err.response.data.message);
        }
      }
    }

    // In dev / sandbox mode without live KYC or offline, simulate verification
    return {
      accountNumber: cleanAccount,
      accountName: 'VERIFIED SCHOLAR ACCOUNT',
      bankId: 0,
      bankCode: cleanBank,
      isSimulated: true,
    };
  }

  /**
   * Processes a bank withdrawal request for a student/user from their available referral balance.
   */
  async requestWithdrawal(userId: string, dto: WithdrawalRequestDto) {
    if (!userId) {
      throw new BadRequestException('User ID is required');
    }

    const amountKobo = Number(dto.amountKobo);
    if (!amountKobo || amountKobo <= 0) {
      throw new BadRequestException('A valid positive withdrawal amount is required');
    }

    const config = await this.getOrCreatePlatformConfig();
    const minimumWithdrawalKobo = config?.minimumWithdrawalKobo ?? 100000;

    if (amountKobo < minimumWithdrawalKobo) {
      const minNaira = (minimumWithdrawalKobo / 100).toLocaleString();
      throw new BadRequestException(
        `Minimum withdrawal amount is ₦${minNaira}`,
      );
    }

    const cleanAccount = dto.accountNumber?.trim();
    if (!cleanAccount || cleanAccount.length !== 10) {
      throw new BadRequestException('Please provide a valid 10-digit account number');
    }
    if (!dto.bankCode || !dto.bankName) {
      throw new BadRequestException('Bank selection is required');
    }
    if (!dto.accountName?.trim()) {
      throw new BadRequestException('Verified account name is required');
    }

    const wallet = await this.prisma.wallet.findUnique({
      where: { userId },
    });

    if (!wallet) {
      throw new BadRequestException('No wallet found for this user');
    }

    if (wallet.availableBalanceKobo < amountKobo) {
      const availableNaira = (wallet.availableBalanceKobo / 100).toLocaleString();
      const requestedNaira = (amountKobo / 100).toLocaleString();
      throw new BadRequestException(
        `Insufficient available balance. You requested ₦${requestedNaira}, but your available balance is ₦${availableNaira}.`,
      );
    }

    const cleanBankCode = dto.bankCode.trim();
    const cleanBankName = dto.bankName.trim();
    const cleanAccountName = dto.accountName.trim();

    let recipientCode =
      wallet.accountNumber === cleanAccount &&
      wallet.bankCode === cleanBankCode &&
      wallet.paystackRecipientCode
        ? wallet.paystackRecipientCode
        : null;

    if (!recipientCode) {
      const created = await this.createOrUpdatePaystackRecipient({
        accountName: cleanAccountName,
        accountNumber: cleanAccount,
        bankCode: cleanBankCode,
        description: `StudentSpark Withdrawal Recipient (${cleanAccountName})`,
      });
      recipientCode = created.recipientCode;
    }

    const withdrawalRef = `WTH-${randomUUID().slice(0, 8).toUpperCase()}`;
    const transferRef = `ssp-wth-${randomUUID().replace(/-/g, '').slice(0, 16)}`;

    // Execute atomic wallet debit and withdrawal request creation
    const [updatedWallet, withdrawal] = await this.prisma.$transaction([
      this.prisma.wallet.update({
        where: { id: wallet.id },
        data: {
          availableBalanceKobo: { decrement: amountKobo },
          pendingBalanceKobo: { increment: amountKobo },
          bankName: cleanBankName,
          bankCode: cleanBankCode,
          accountNumber: cleanAccount,
          accountName: cleanAccountName,
          paystackRecipientCode: recipientCode,
        },
      }),
      this.prisma.withdrawalRequest.create({
        data: {
          walletId: wallet.id,
          userId,
          amountKobo,
          status: 'PENDING',
          paystackRecipientCode: recipientCode,
          paystackTransferRef: transferRef,
          paystackTransferStatus: 'PENDING',
          bankDetailsJson: {
            bankName: cleanBankName,
            bankCode: cleanBankCode,
            accountNumber: cleanAccount,
            accountName: cleanAccountName,
          },
        },
      }),
      this.prisma.walletTransaction.create({
        data: {
          walletId: wallet.id,
          type: 'DEBIT',
          category: 'WITHDRAWAL',
          amountKobo,
          reference: withdrawalRef,
          description: `Withdrawal request to ${cleanBankName} (${cleanAccount})`,
        },
      }),
    ]);

    const amountNaira = (amountKobo / 100).toLocaleString();

    // Dispatch 3-channel alert: In-App, Push & Email
    void this.notifications.dispatchNotification({
      userId,
      title: '💸 Withdrawal Request Submitted!',
      body: `Your request to withdraw ₦${amountNaira} to ${dto.bankName} (${cleanAccount}) is currently being processed.`,
      category: 'WALLET',
      deepLink: '/referrals',
      channels: { inApp: true, push: true, email: true },
      emailSubject: `StudentSpark Withdrawal Notice: ₦${amountNaira} Pending`,
    });

    return {
      success: true,
      message: `Withdrawal request of ₦${amountNaira} submitted successfully and is pending review.`,
      withdrawal,
      wallet: updatedWallet,
    };
  }

  /**
   * Simulates or awards a referral reward manually (useful for testing or subscription webhook hooks).
   */
  async simulateReferralReward(dto: SimulateReferralRewardDto) {
    let referrerUser = null;
    if (dto.referralCode?.trim()) {
      referrerUser = await this.prisma.user.findUnique({
        where: { referralCode: dto.referralCode.trim().toUpperCase() },
      });
    } else if (dto.referrerId?.trim()) {
      referrerUser = await this.prisma.user.findUnique({
        where: { id: dto.referrerId.trim() },
      });
    }

    if (!referrerUser) {
      throw new NotFoundException(
        `Referrer with code "${dto.referralCode}" or ID not found`,
      );
    }

    const paidNaira = Number(dto.amountPaidNaira) || 3000; // default standard Premium subscription
    const config = await this.getOrCreatePlatformConfig();
    const commissionPercent = config?.studentReferralCommissionPercent ?? 20.0;
    const commissionNaira = Math.round((paidNaira * commissionPercent) / 100);
    const commissionKobo = commissionNaira * 100;

    const wallet = await this.prisma.wallet.upsert({
      where: { userId: referrerUser.id },
      update: {
        availableBalanceKobo: { increment: commissionKobo },
      },
      create: {
        userId: referrerUser.id,
        availableBalanceKobo: commissionKobo,
      },
    });

    const txRef = `REF-SIM-${randomUUID().slice(0, 8).toUpperCase()}`;

    await this.prisma.walletTransaction.create({
      data: {
        walletId: wallet.id,
        type: 'CREDIT',
        category: 'REFERRAL_COMMISSION',
        amountKobo: commissionKobo,
        reference: txRef,
        description: `${commissionPercent}% Referral reward earned (₦${commissionNaira.toLocaleString()})`,
      },
    });

    // Dispatch 3-channel alert
    void this.notifications.dispatchNotification({
      userId: referrerUser.id,
      title: `💰 You Earned ₦${commissionNaira.toLocaleString()} Referral Reward!`,
      body: `A friend subscribed with your code! ₦${commissionNaira.toLocaleString()} has been added to your StudentSpark Wallet.`,
      category: 'WALLET',
      deepLink: '/referrals',
      channels: { inApp: true, push: true, email: true },
      emailSubject: `💰 You earned ₦${commissionNaira.toLocaleString()} on StudentSpark!`,
    });

    return {
      success: true,
      message: `Credited ₦${commissionNaira.toLocaleString()} referral commission to ${referrerUser.email}`,
      referrerId: referrerUser.id,
      commissionNaira,
      commissionKobo,
      walletBalanceKobo: wallet.availableBalanceKobo,
    };
  }

  private async finalizeWithdrawalPaid(
    withdrawal: {
      id: string;
      walletId: string;
      userId: string;
      amountKobo: number;
    },
    meta: {
      paystackRecipientCode?: string | null;
      paystackTransferCode?: string | null;
      paystackTransferRef?: string | null;
      paystackTransferStatus: string;
    },
  ) {
    const amountNaira = (withdrawal.amountKobo / 100).toLocaleString();

    await this.prisma.$transaction([
      this.prisma.wallet.update({
        where: { id: withdrawal.walletId },
        data: {
          pendingBalanceKobo: { decrement: withdrawal.amountKobo },
          totalWithdrawnKobo: { increment: withdrawal.amountKobo },
        },
      }),
      this.prisma.withdrawalRequest.update({
        where: { id: withdrawal.id },
        data: {
          status: 'PAID',
          processedAt: new Date(),
          ...(meta.paystackRecipientCode !== undefined
            ? { paystackRecipientCode: meta.paystackRecipientCode }
            : {}),
          ...(meta.paystackTransferCode !== undefined
            ? { paystackTransferCode: meta.paystackTransferCode }
            : {}),
          ...(meta.paystackTransferRef !== undefined
            ? { paystackTransferRef: meta.paystackTransferRef }
            : {}),
          paystackTransferStatus: meta.paystackTransferStatus,
        },
      }),
    ]);

    void this.notifications.dispatchNotification({
      userId: withdrawal.userId,
      title: '🎉 Payout Sent to Your Bank Account!',
      body: `Your withdrawal of ₦${amountNaira} has been approved and paid out to your bank account.`,
      category: 'WALLET',
      deepLink: '/referrals',
      channels: { inApp: true, push: true, email: true },
      emailSubject: `StudentSpark Payout Complete: ₦${amountNaira} Sent`,
    });
  }

  private async refundRejectedWithdrawal(
    withdrawal: {
      id: string;
      walletId: string;
      userId: string;
      amountKobo: number;
      status: string;
    },
    rejectReason: string,
    transferStatus?: string,
  ) {
    const amountNaira = (withdrawal.amountKobo / 100).toLocaleString();
    const wasAlreadyPaid = withdrawal.status === 'PAID';

    await this.prisma.$transaction([
      this.prisma.wallet.update({
        where: { id: withdrawal.walletId },
        data: {
          ...(wasAlreadyPaid
            ? { totalWithdrawnKobo: { decrement: withdrawal.amountKobo } }
            : { pendingBalanceKobo: { decrement: withdrawal.amountKobo } }),
          availableBalanceKobo: { increment: withdrawal.amountKobo },
        },
      }),
      this.prisma.withdrawalRequest.update({
        where: { id: withdrawal.id },
        data: {
          status: 'REJECTED',
          rejectionReason: rejectReason,
          processedAt: new Date(),
          ...(transferStatus ? { paystackTransferStatus: transferStatus } : {}),
        },
      }),
      this.prisma.walletTransaction.create({
        data: {
          walletId: withdrawal.walletId,
          type: 'CREDIT',
          category: 'REFUND',
          amountKobo: withdrawal.amountKobo,
          reference: `REFUND-${randomUUID().slice(0, 8).toUpperCase()}`,
          description: `Refund for ${wasAlreadyPaid ? 'reversed transfer' : 'rejected withdrawal'}: ${rejectReason}`,
        },
      }),
    ]);

    void this.notifications.dispatchNotification({
      userId: withdrawal.userId,
      title: '⚠️ Withdrawal Request Declined',
      body: `Your withdrawal of ₦${amountNaira} was declined (${rejectReason}). The funds have been refunded to your available balance.`,
      category: 'WALLET',
      deepLink: '/referrals',
      channels: { inApp: true, push: true, email: true },
      emailSubject: `StudentSpark Withdrawal Notice: Funds Refunded`,
    });
  }

  /**
   * SuperAdmin / Payout status processor (Approve & pay via Paystack Transfers API or manual settlement, or Reject).
   */
  async processWithdrawalStatus(dto: ProcessWithdrawalStatusDto) {
    const { withdrawalId, action, reason, payoutMode } = dto;

    const withdrawal = await this.prisma.withdrawalRequest.findUnique({
      where: { id: withdrawalId },
      include: { wallet: true },
    });

    if (!withdrawal) {
      throw new NotFoundException(`Withdrawal request ${withdrawalId} not found`);
    }

    if (withdrawal.status === 'PAID') {
      throw new BadRequestException('This withdrawal has already been paid');
    }
    if (withdrawal.status === 'REJECTED') {
      throw new BadRequestException(
        'This withdrawal has already been rejected and refunded',
      );
    }

    const amountNaira = (withdrawal.amountKobo / 100).toLocaleString();

    if (action === 'PAY' || action === 'APPROVE') {
      if (
        withdrawal.status === 'APPROVED' &&
        withdrawal.paystackTransferCode &&
        withdrawal.paystackTransferStatus !== 'FAILED'
      ) {
        throw new BadRequestException(
          'A Paystack transfer is already in progress for this withdrawal',
        );
      }

      if (payoutMode === 'MANUAL') {
        await this.finalizeWithdrawalPaid(withdrawal, {
          paystackTransferStatus: 'MANUAL',
        });
        return {
          success: true,
          message: `Withdrawal of ₦${amountNaira} marked as PAID (Manual)`,
          status: 'PAID',
        };
      }

      const bankDetails = (withdrawal.bankDetailsJson || {}) as Record<
        string,
        any
      >;
      let recipientCode =
        withdrawal.paystackRecipientCode ||
        withdrawal.wallet.paystackRecipientCode ||
        null;

      if (!recipientCode) {
        if (!bankDetails.accountNumber || !bankDetails.bankCode) {
          throw new BadRequestException(
            'Missing bank account details for Paystack transfer recipient',
          );
        }
        const created = await this.createOrUpdatePaystackRecipient({
          accountName:
            bankDetails.accountName ||
            withdrawal.wallet.accountName ||
            'StudentSpark User',
          accountNumber: String(bankDetails.accountNumber),
          bankCode: String(bankDetails.bankCode),
          description: `StudentSpark Payout Recipient (${withdrawal.id.slice(0, 8)})`,
        });
        recipientCode = created.recipientCode;
        await this.prisma.wallet.update({
          where: { id: withdrawal.walletId },
          data: { paystackRecipientCode: recipientCode },
        });
      }

      const transferRef =
        withdrawal.paystackTransferRef ||
        `ssp-wth-${randomUUID().replace(/-/g, '').slice(0, 16)}`;

      await this.prisma.withdrawalRequest.update({
        where: { id: withdrawal.id },
        data: {
          paystackRecipientCode: recipientCode,
          paystackTransferRef: transferRef,
        },
      });

      const paystackSecret = this.getPaystackSecret();
      if (!paystackSecret) {
        if (this.isPaystackLiveMode()) {
          throw new BadRequestException('Paystack secret key is not configured');
        }
        const simCode = `TRF_TEST_${randomUUID().slice(0, 8).toUpperCase()}`;
        await this.finalizeWithdrawalPaid(withdrawal, {
          paystackRecipientCode: recipientCode,
          paystackTransferCode: simCode,
          paystackTransferRef: transferRef,
          paystackTransferStatus: 'TEST_SIMULATED',
        });
        return {
          success: true,
          isSimulated: true,
          status: 'PAID',
          paystackTransferCode: simCode,
          paystackTransferRef: transferRef,
          message: `Withdrawal of ₦${amountNaira} marked PAID (Paystack test simulation — no secret key)`,
        };
      }

      try {
        const transferRes = await axios.post(
          'https://api.paystack.co/transfer',
          {
            source: 'balance',
            amount: withdrawal.amountKobo,
            recipient: recipientCode,
            reference: transferRef,
            reason: `StudentSpark Wallet Payout (${withdrawal.id.slice(0, 8)})`,
          },
          {
            headers: {
              Authorization: `Bearer ${paystackSecret}`,
              'Content-Type': 'application/json',
            },
            timeout: 12000,
          },
        );

        const transferData = transferRes.data?.data;
        if (!transferRes.data?.status || !transferData) {
          throw new BadRequestException(
            transferRes.data?.message || 'Paystack transfer initiation failed',
          );
        }

        const transferCode: string | null = transferData.transfer_code || null;
        const transferStatus = String(
          transferData.status || 'pending',
        ).toLowerCase();

        if (transferStatus === 'success') {
          await this.finalizeWithdrawalPaid(withdrawal, {
            paystackRecipientCode: recipientCode,
            paystackTransferCode: transferCode,
            paystackTransferRef: transferRef,
            paystackTransferStatus: 'SUCCESS',
          });
          return {
            success: true,
            isSimulated: false,
            status: 'PAID',
            paystackTransferCode: transferCode,
            paystackTransferRef: transferRef,
            message: `Paystack transfer of ₦${amountNaira} completed (${transferCode || transferRef})`,
          };
        }

        const upperStatus = transferStatus.toUpperCase();
        await this.prisma.withdrawalRequest.update({
          where: { id: withdrawal.id },
          data: {
            status: 'APPROVED',
            paystackRecipientCode: recipientCode,
            paystackTransferCode: transferCode,
            paystackTransferRef: transferRef,
            paystackTransferStatus: upperStatus,
          },
        });

        void this.notifications.dispatchNotification({
          userId: withdrawal.userId,
          title: '🏦 Paystack Bank Transfer Initiated',
          body: `Your payout of ₦${amountNaira} has been queued with Paystack (${upperStatus}) and will settle to your bank shortly.`,
          category: 'WALLET',
          deepLink: '/referrals',
          channels: { inApp: true, push: true, email: true },
          emailSubject: `StudentSpark Payout Queued: ₦${amountNaira}`,
        });

        return {
          success: true,
          isSimulated: false,
          status: 'APPROVED',
          paystackTransferCode: transferCode,
          paystackTransferRef: transferRef,
          paystackTransferStatus: upperStatus,
          message: `Paystack transfer initiated (${upperStatus}: ${transferCode || transferRef}). Finalizing via webhook.`,
        };
      } catch (err: any) {
        const paystackErrMsg =
          err?.response?.data?.message ||
          err?.message ||
          'Paystack transfer request failed';

        if (this.isPaystackLiveMode()) {
          throw new BadRequestException(paystackErrMsg);
        }

        this.logger.warn(
          `Paystack test mode transfer simulated (${paystackErrMsg})`,
        );
        const simCode = `TRF_TEST_${randomUUID().slice(0, 8).toUpperCase()}`;
        await this.finalizeWithdrawalPaid(withdrawal, {
          paystackRecipientCode: recipientCode,
          paystackTransferCode: simCode,
          paystackTransferRef: transferRef,
          paystackTransferStatus: 'TEST_SIMULATED',
        });

        return {
          success: true,
          isSimulated: true,
          status: 'PAID',
          paystackTransferCode: simCode,
          paystackTransferRef: transferRef,
          message: `Withdrawal of ₦${amountNaira} paid (Paystack test-mode simulation: ${paystackErrMsg})`,
        };
      }
    }

    if (action === 'REJECT') {
      const rejectReason =
        reason || 'Bank details mismatch or compliance rejection';
      await this.refundRejectedWithdrawal(withdrawal, rejectReason);

      return {
        success: true,
        message: `Withdrawal of ₦${amountNaira} rejected and refunded to wallet`,
        status: 'REJECTED',
      };
    }

    throw new BadRequestException(`Unsupported action: ${action}`);
  }

  /**
   * Handles Paystack `transfer.success`, `transfer.failed`, and `transfer.reversed` webhooks.
   */
  async handlePaystackTransferWebhook(event: any) {
    const eventType = event?.event;
    if (
      eventType !== 'transfer.success' &&
      eventType !== 'transfer.failed' &&
      eventType !== 'transfer.reversed'
    ) {
      return { status: 'ignored', message: `Unhandled transfer event: ${eventType}` };
    }

    const data = event?.data || {};
    const transferRef = data.reference ? String(data.reference) : null;
    const transferCode = data.transfer_code ? String(data.transfer_code) : null;

    if (!transferRef && !transferCode) {
      return {
        status: 'ignored',
        message: 'No transfer reference or transfer_code in webhook payload',
      };
    }

    const orClauses: any[] = [];
    if (transferRef) orClauses.push({ paystackTransferRef: transferRef });
    if (transferCode) orClauses.push({ paystackTransferCode: transferCode });

    const withdrawal = await this.prisma.withdrawalRequest.findFirst({
      where: { OR: orClauses },
      include: { wallet: true },
    });

    if (!withdrawal) {
      return {
        status: 'ignored',
        message: 'Matching withdrawal request not found',
      };
    }

    if (eventType === 'transfer.success') {
      if (withdrawal.status === 'PAID') {
        return { status: 'already_processed', withdrawalId: withdrawal.id };
      }
      await this.finalizeWithdrawalPaid(withdrawal, {
        paystackTransferCode: transferCode || withdrawal.paystackTransferCode,
        paystackTransferRef: transferRef || withdrawal.paystackTransferRef,
        paystackTransferStatus: 'SUCCESS',
      });
      return { status: 'success', withdrawalId: withdrawal.id, action: 'PAID' };
    }

    if (withdrawal.status === 'REJECTED') {
      return { status: 'already_processed', withdrawalId: withdrawal.id };
    }

    const reason =
      data.complete_message ||
      data.status ||
      (eventType === 'transfer.reversed'
        ? 'Transfer reversed by bank/Paystack'
        : 'Paystack bank transfer failed');

    await this.refundRejectedWithdrawal(
      withdrawal,
      String(reason),
      eventType === 'transfer.reversed' ? 'REVERSED' : 'FAILED',
    );

    return {
      status: 'success',
      withdrawalId: withdrawal.id,
      action: 'REFUNDED',
    };
  }
}
