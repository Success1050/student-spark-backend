import { Injectable } from '@nestjs/common';
import * as crypto from 'crypto';

export interface WatermarkPayload {
  watermarkText: string;
  studentIdentifier: string;
  issuedAt: string;
  allowRawDownload: boolean;
  blockScreenshots: boolean;
}

export interface BookChapter {
  id: string;
  chapterNumber: number;
  title: string;
  summary: string;
  content: string;
  keyPoints: string[];
  selfCheckQuestions: {
    question: string;
    answer: string;
  }[];
}

/**
 * Generates diagonal buyer watermarks (Full Name, Email, Matric/Student ID)
 * and encrypted in-app reader stream tokens so paid PDFs cannot be pirated on WhatsApp.
 */
@Injectable()
export class DrmWatermarkService {
  /**
   * Generates custom diagonal watermark text and security policy.
   */
  generateBuyerWatermarkPayload(buyer: {
    fullName?: string;
    email?: string;
    studentCode?: string;
  }): WatermarkPayload {
    const studentIdentifier = (
      buyer.studentCode ||
      buyer.email ||
      buyer.fullName ||
      'VERIFIED_STUDENT'
    ).trim();

    const timestamp = new Date().toLocaleDateString('en-GB', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    });

    const watermarkText = `LICENSED TO ${buyer.fullName || 'STUDENT'} (${buyer.email || 'N/A'}) • ID: ${studentIdentifier} • DATE: ${timestamp} • STUDENTSPARK DRM PROTECTED • RE-DISTRIBUTION PROHIBITED`;

    return {
      watermarkText,
      studentIdentifier,
      issuedAt: new Date().toISOString(),
      allowRawDownload: false,
      blockScreenshots: true,
    };
  }

  /**
   * Generates a cryptographically secure offline license token.
   */
  generateOfflineLicenseToken(itemId: string, buyerId: string): string {
    const hash = crypto
      .createHmac('sha256', process.env.JWT_SECRET || 'studentspark_drm_secret_key')
      .update(`${itemId}:${buyerId}:${Date.now()}:${crypto.randomBytes(8).toString('hex')}`)
      .digest('hex');
    return `DRM-${hash.substring(0, 32).toUpperCase()}`;
  }

}
