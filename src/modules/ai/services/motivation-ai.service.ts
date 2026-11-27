import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import { OpenAiService } from './openai.service.js';

const FALLBACK_MOTIVATIONS = [
  'Small steps every day add up to big results. Stay focused, stay consistent. Your future self will thank you.',
  'Progress, not perfection. One page, one topic, one win at a time. Keep showing up.',
  'Discipline beats motivation. Start for just ten minutes today. Momentum will do the rest.',
  'Every expert was once a beginner. Ask questions, practise often. You are closer than you think.',
  'Focus on understanding, not memorising. Review a little every day. Consistency turns effort into excellence.',
];

/**
 * Merged from studentspark_backend/AIRoutes/motivationGen.js
 * Generates a short 3-line motivational quote for students and updates user profile.
 */
@Injectable()
export class MotivationAiService {
  private readonly logger = new Logger(MotivationAiService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly openAiService: OpenAiService,
  ) {}

  async generateDailyMotivation(userId: string): Promise<string> {
    if (!userId) {
      throw new BadRequestException('Missing userId in request body');
    }

    // Motivation is a nice-to-have: if the AI provider is unavailable (missing/invalid key,
    // quota, outage) fall back to a curated message instead of failing the request.
    let motivation: string;
    try {
      motivation = (
        await this.openAiService.chatCompletion({
          taskType: 'TUTOR',
          userPrompt:
            'Generate a short, 3-line motivational quote for students about focus, consistency, and learning. Keep it inspiring and original.',
          maxTokens: 60,
          temperature: 0.8,
        })
      ).trim();
      if (!motivation) throw new Error('Empty AI response');
    } catch (err) {
      this.logger.warn(`AI motivation unavailable, using fallback: ${(err as Error).message}`);
      motivation = FALLBACK_MOTIVATIONS[Math.floor(Math.random() * FALLBACK_MOTIVATIONS.length)];
    }

    await this.prisma.user
      .update({
        where: { id: userId },
        data: { motivation },
      })
      .catch((err) => this.logger.warn(`Profile motivation update skipped: ${err.message}`));

    return motivation;
  }
}
