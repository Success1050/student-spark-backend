import { Injectable, Logger, Optional } from '@nestjs/common';
import axios from 'axios';
import OpenAI from 'openai';
import { PrismaService } from '../../../database/prisma.service.js';

export type AiTaskType = 'TUTOR' | 'SUMMARIZER' | 'QUIZ' | 'RESEARCH' | 'DEFAULT';
export type AiProviderType = 'OPENAI' | 'GEMINI';

export const SUPPORTED_AI_MODELS: Record<AiProviderType, string[]> = {
  OPENAI: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini', 'gpt-4.1', 'o4-mini'],
  GEMINI: [
    'gemini-2.5-flash',
    'gemini-2.5-pro',
    'gemini-2.0-flash',
    'gemini-1.5-pro',
    'gemini-1.5-flash',
  ],
};

interface CachedAiConfig {
  provider: AiProviderType;
  models: {
    TUTOR: string;
    SUMMARIZER: string;
    QUIZ: string;
    RESEARCH: string;
  };
  geminiApiKey: string;
  fetchedAt: number;
}

/**
 * Unified Multi-Provider AI Client (OpenAI default + runtime-switchable Google Gemini).
 * Reads live model & provider configuration from PlatformConfig (key="GLOBAL") with a 15s cache.
 */
@Injectable()
export class OpenAiService {
  private readonly logger = new Logger(OpenAiService.name);
  private client: OpenAI | null = null;
  private configCache: CachedAiConfig | null = null;
  private static readonly CONFIG_TTL_MS = 15_000;

  constructor(@Optional() private readonly prisma?: PrismaService) {}

  getClient(): OpenAI {
    if (!this.client) {
      this.client = new OpenAI({
        apiKey: process.env.OPENAI_API_KEY || 'missing-openai-key',
      });
    }
    return this.client;
  }

  invalidateConfigCache() {
    this.configCache = null;
  }

  async getRuntimeAiConfig(
    taskType: AiTaskType = 'DEFAULT',
  ): Promise<{ provider: AiProviderType; model: string; geminiApiKey: string }> {
    const now = Date.now();
    if (
      !this.configCache ||
      now - this.configCache.fetchedAt >= OpenAiService.CONFIG_TTL_MS
    ) {
      const defaultModel = process.env.OPENAI_MODEL || 'gpt-4o-mini';
      let provider: AiProviderType = 'OPENAI';
      let tutorModel = defaultModel;
      let summarizerModel = defaultModel;
      let quizModel = defaultModel;
      let researchModel = defaultModel;
      let geminiKeyOverride = '';

      if (this.prisma) {
        try {
          const cfg = await this.prisma.platformConfig.findUnique({
            where: { key: 'GLOBAL' },
            select: {
              aiProvider: true,
              aiTutorModel: true,
              aiSummarizerModel: true,
              aiQuizModel: true,
              aiResearchModel: true,
              geminiApiKeyOverride: true,
            },
          });
          if (cfg) {
            provider =
              String(cfg.aiProvider || 'OPENAI').toUpperCase() === 'GEMINI'
                ? 'GEMINI'
                : 'OPENAI';
            tutorModel = cfg.aiTutorModel || defaultModel;
            summarizerModel = cfg.aiSummarizerModel || defaultModel;
            quizModel = cfg.aiQuizModel || defaultModel;
            researchModel = cfg.aiResearchModel || defaultModel;
            geminiKeyOverride = cfg.geminiApiKeyOverride || '';
          }
        } catch (err) {
          this.logger.warn(`Failed to load PlatformConfig AI settings: ${String(err)}`);
        }
      }

      this.configCache = {
        provider,
        models: {
          TUTOR: tutorModel,
          SUMMARIZER: summarizerModel,
          QUIZ: quizModel,
          RESEARCH: researchModel,
        },
        geminiApiKey: geminiKeyOverride || process.env.GEMINI_API_KEY || '',
        fetchedAt: now,
      };
    }

    const rawModel =
      taskType === 'DEFAULT'
        ? this.configCache.models.TUTOR
        : this.configCache.models[taskType];

    let resolvedModel = rawModel;
    if (this.configCache.provider === 'GEMINI') {
      if (!rawModel.toLowerCase().startsWith('gemini')) {
        resolvedModel = 'gemini-2.5-flash';
      }
      if (!this.configCache.geminiApiKey) {
        this.logger.warn(
          'AI provider is set to GEMINI, but neither GEMINI_API_KEY nor geminiApiKeyOverride is configured; falling back to OpenAI.',
        );
        return {
          provider: 'OPENAI',
          model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
          geminiApiKey: '',
        };
      }
    } else if (rawModel.toLowerCase().startsWith('gemini')) {
      resolvedModel = process.env.OPENAI_MODEL || 'gpt-4o-mini';
    }

    return {
      provider: this.configCache.provider,
      model: resolvedModel,
      geminiApiKey: this.configCache.geminiApiKey,
    };
  }

  async hasConfiguredKey(taskType: AiTaskType = 'DEFAULT'): Promise<boolean> {
    const runtime = await this.getRuntimeAiConfig(taskType);
    if (runtime.provider === 'GEMINI') {
      return Boolean(runtime.geminiApiKey);
    }
    return Boolean(
      process.env.OPENAI_API_KEY &&
        process.env.OPENAI_API_KEY !== 'missing-openai-key' &&
        !process.env.OPENAI_API_KEY.includes('your_'),
    );
  }

  async chatCompletion(params: {
    systemPrompt?: string;
    userPrompt: string;
    temperature?: number;
    maxTokens?: number;
    taskType?: AiTaskType;
    modelOverride?: string;
  }): Promise<string> {
    const messages: Array<{
      role: 'system' | 'user' | 'assistant';
      content: string;
    }> = [];
    if (params.systemPrompt) {
      messages.push({ role: 'system', content: params.systemPrompt });
    }
    messages.push({ role: 'user', content: params.userPrompt });

    return this.chatMessagesCompletion({
      messages,
      temperature: params.temperature,
      maxTokens: params.maxTokens,
      taskType: params.taskType,
      modelOverride: params.modelOverride,
    });
  }

  async chatMessagesCompletion(params: {
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
    temperature?: number;
    maxTokens?: number;
    taskType?: AiTaskType;
    modelOverride?: string;
  }): Promise<string> {
    const runtime = await this.getRuntimeAiConfig(params.taskType || 'DEFAULT');
    const chosenModel = params.modelOverride || runtime.model;

    if (runtime.provider === 'GEMINI' && runtime.geminiApiKey) {
      const systemMessages = params.messages
        .filter((m) => m.role === 'system')
        .map((m) => m.content)
        .join('\n\n');
      const contents = params.messages
        .filter((m) => m.role !== 'system')
        .map((m) => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }],
        }));

      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(chosenModel)}:generateContent?key=${encodeURIComponent(runtime.geminiApiKey)}`;
      const payload: Record<string, any> = {
        contents,
        generationConfig: {
          temperature: params.temperature ?? 0.5,
          ...(params.maxTokens ? { maxOutputTokens: params.maxTokens } : {}),
        },
      };
      if (systemMessages) {
        payload.systemInstruction = { parts: [{ text: systemMessages }] };
      }

      const { data } = await axios.post(endpoint, payload, { timeout: 60000 });
      const parts = data?.candidates?.[0]?.content?.parts;
      if (Array.isArray(parts)) {
        return parts
          .map((p: any) => p?.text || '')
          .join('')
          .trim();
      }
      return '';
    }

    const response = await this.getClient().chat.completions.create({
      model: chosenModel,
      messages: params.messages,
      temperature: params.temperature ?? 0.5,
      max_tokens: params.maxTokens,
    });

    return response.choices[0]?.message?.content?.trim() ?? '';
  }

  async extractTextFromImageBatch(base64Images: string[]): Promise<string> {
    const runtime = await this.getRuntimeAiConfig('SUMMARIZER');

    if (runtime.provider === 'GEMINI' && runtime.geminiApiKey) {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(runtime.model)}:generateContent?key=${encodeURIComponent(runtime.geminiApiKey)}`;
      const parts: any[] = [
        { text: 'Extract all readable text from these images. Preserve layout.' },
        ...base64Images.map((base64) => ({
          inlineData: {
            mimeType: 'image/jpeg',
            data: base64
              .replace(/^data:image\/\w+;base64,/, '')
              .replace(/\s+/g, ''),
          },
        })),
      ];
      const { data } = await axios.post(
        endpoint,
        { contents: [{ role: 'user', parts }] },
        { timeout: 60000 },
      );
      const outParts = data?.candidates?.[0]?.content?.parts;
      if (Array.isArray(outParts)) {
        return outParts
          .map((p: any) => p?.text || '')
          .join('')
          .trim();
      }
      return '';
    }

    const response = await this.getClient().chat.completions.create({
      model: runtime.model,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'Extract all readable text from these images. Preserve layout.',
            },
            ...base64Images.map((base64) => ({
              type: 'image_url' as const,
              image_url: {
                url: `data:image/jpeg;base64,${base64
                  .replace(/^data:image\/\w+;base64,/, '')
                  .replace(/\s+/g, '')}`,
              },
            })),
          ],
        },
      ],
    });

    return response.choices[0]?.message?.content?.trim() ?? '';
  }

  splitTextIntoChunks(text: string, maxChars = 30000): string[] {
    const chunks: string[] = [];
    for (let i = 0; i < text.length; i += maxChars) {
      chunks.push(text.substring(i, i + maxChars));
    }
    return chunks;
  }

  cleanJsonOutput<T>(rawContent: string, fallback: T): T {
    const cleaned = rawContent
      .replace(/```json/gi, '')
      .replace(/```/g, '')
      .trim();
    try {
      return JSON.parse(cleaned) as T;
    } catch (error) {
      this.logger.error('Failed to parse AI JSON response', error);
      return fallback;
    }
  }
}
