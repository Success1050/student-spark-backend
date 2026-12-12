import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { v2 as cloudinary } from 'cloudinary';

/**
 * Replaces supabase.storage.from('notes') and supabase.storage.from('avatars')
 * Uses Cloudinary configured in student-spark/.env
 */
@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);

  constructor() {
    cloudinary.config({
      cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
      api_key: process.env.CLOUDINARY_API_KEY,
      api_secret: process.env.CLOUDINARY_API_SECRET,
    });
  }

  async uploadPdfBuffer(
    fileBuffer: Buffer,
    fileName: string,
    folder: 'notes' | 'past-questions' | 'marketplace' | 'report-cards' = 'notes',
  ): Promise<{ filePath: string; publicUrl: string }> {
    this.logger.log(`Uploading ${fileName} (${fileBuffer.byteLength} bytes) to Cloudinary/${folder}`);

    // Strip trailing .pdf from Cloudinary raw public_id so direct delivery
    // is never blocked by Cloudinary's raw .pdf ACL restriction (HTTP 401).
    const cleanPublicId = fileName.replace(/\.pdf$/i, '');

    return new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder: `studentspark/${folder}`,
          public_id: cleanPublicId,
          resource_type: 'raw',
        },
        (error, result) => {
          if (error || !result) {
            this.logger.error('Cloudinary upload error', error);
            return reject(error ?? new Error('Cloudinary upload failed'));
          }
          resolve({
            filePath: result.public_id,
            publicUrl: result.secure_url,
          });
        },
      );
      uploadStream.end(fileBuffer);
    });
  }

  /**
   * Uploads a (possibly very large) file from local disk using Cloudinary's chunked upload,
   * so whole textbooks never have to be held in memory as a single Buffer.
   */
  async uploadLocalFile(
    localPath: string,
    fileName: string,
    folder: 'notes' | 'past-questions' | 'marketplace' | 'report-cards' = 'notes',
  ): Promise<{ filePath: string; publicUrl: string }> {
    const cleanPublicId = fileName.replace(/\.pdf$/i, '');
    return new Promise((resolve, reject) => {
      cloudinary.uploader.upload_large(
        localPath,
        {
          folder: `studentspark/${folder}`,
          public_id: cleanPublicId,
          resource_type: 'raw',
          chunk_size: 20 * 1024 * 1024,
        },
        (error, result) => {
          if (error || !result) {
            this.logger.error('Cloudinary large upload error', error);
            return reject(error ?? new Error('Cloudinary upload failed'));
          }
          resolve({ filePath: result.public_id, publicUrl: result.secure_url });
        },
      );
    });
  }

  /**
   * Resolves a Cloudinary raw PDF URL into an accessible HTTPS download URL.
   * Existing uploads whose public_id ended with `.pdf` return HTTP 401 on direct
   * `res.cloudinary.com` delivery; `private_download_url` serves them with HTTP 200.
   */
  getAccessiblePdfUrl(fileUrl?: string | null): string | null {
    if (!fileUrl) return null;
    const match = fileUrl.match(/res\.cloudinary\.com\/[^/]+\/raw\/upload\/(?:v\d+\/)?(.+)$/i);
    if (!match) return fileUrl;

    const publicId = decodeURIComponent(match[1]);
    if (!/\.pdf$/i.test(publicId)) {
      return fileUrl;
    }

    try {
      return cloudinary.utils.private_download_url(publicId, '', {
        resource_type: 'raw',
        type: 'upload',
        expires_at: Math.floor(Date.now() / 1000) + 3600,
      });
    } catch (error) {
      this.logger.warn(`Failed to sign Cloudinary PDF URL for ${publicId}`, error);
      return fileUrl;
    }
  }

  async uploadDocumentBuffer(
    fileBuffer: Buffer,
    fileName: string,
    folder: 'community-docs' | 'notes' | 'past-questions' | 'marketplace' | 'report-cards' | 'opportunities' = 'community-docs',
  ): Promise<{ filePath: string; publicUrl: string }> {
    this.logger.log(`Uploading document ${fileName} (${fileBuffer.byteLength} bytes) to Cloudinary/${folder}`);

    // Strip trailing .pdf from Cloudinary raw public_id so direct delivery
    // never triggers Cloudinary's raw .pdf ACL restriction (HTTP 401).
    const cleanPublicId = fileName.replace(/\.pdf$/i, '');

    return new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder: `studentspark/${folder}`,
          public_id: cleanPublicId,
          resource_type: 'raw',
        },
        (error, result) => {
          if (error || !result) {
            this.logger.error('Cloudinary document upload error', error);
            return reject(error ?? new Error('Cloudinary document upload failed'));
          }
          resolve({
            filePath: result.public_id,
            publicUrl: result.secure_url,
          });
        },
      );
      uploadStream.end(fileBuffer);
    });
  }

  async uploadImageBuffer(
    fileBuffer: Buffer,
    fileName: string,
    folder: 'sug-candidates' | 'avatars' | 'marketplace' | 'community-images' | 'school-logos' | 'support-screenshots' | 'opportunities' = 'sug-candidates',
  ): Promise<{ filePath: string; publicUrl: string }> {
    this.logger.log(`Uploading image ${fileName} (${fileBuffer.byteLength} bytes) to Cloudinary/${folder}`);

    const cleanPublicId = fileName.replace(/\.(png|jpe?g|webp|gif)$/i, '');

    return new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder: `studentspark/${folder}`,
          public_id: cleanPublicId,
          resource_type: 'image',
        },
        (error, result) => {
          if (error || !result) {
            this.logger.error('Cloudinary image upload error', error);
            return reject(error ?? new Error('Cloudinary image upload failed'));
          }
          resolve({
            filePath: result.public_id,
            publicUrl: result.secure_url,
          });
        },
      );
      uploadStream.end(fileBuffer);
    });
  }

  /** Voice notes / audio clips. Cloudinary keeps audio under the "video" resource type. */
  async uploadAudioBuffer(
    fileBuffer: Buffer,
    fileName: string,
    folder: 'community-audio' = 'community-audio',
  ): Promise<{ filePath: string; publicUrl: string }> {
    this.logger.log(`Uploading audio ${fileName} (${fileBuffer.byteLength} bytes) to Cloudinary/${folder}`);
    const cleanPublicId = fileName.replace(/\.(m4a|mp3|aac|wav|ogg|webm|caf|3gp)$/i, '');
    return new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        { folder: `studentspark/${folder}`, public_id: cleanPublicId, resource_type: 'video' },
        (error, result) => {
          if (error || !result) {
            this.logger.error('Cloudinary audio upload error', error);
            return reject(error ?? new Error('Cloudinary audio upload failed'));
          }
          resolve({ filePath: result.public_id, publicUrl: result.secure_url });
        },
      );
      uploadStream.end(fileBuffer);
    });
  }

  /**
   * Validates an uploaded profile/logo image (type + size) and uploads it.
   * Accepts JPEG, PNG or WEBP up to 5 MB. Returns the public HTTPS URL.
   */
  async uploadProfileImage(
    file: { buffer?: Buffer; mimetype?: string; size?: number; originalname?: string } | undefined,
    folder: 'avatars' | 'school-logos' | 'support-screenshots',
    ownerKey: string,
  ): Promise<string> {
    const allowed = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
    if (!file?.buffer?.byteLength) {
      throw new BadRequestException('No image uploaded');
    }
    if (!file.mimetype || !allowed.includes(file.mimetype.toLowerCase())) {
      throw new BadRequestException('Only JPEG, PNG or WEBP images are allowed');
    }
    if (file.buffer.byteLength > 5 * 1024 * 1024) {
      throw new BadRequestException('Image must be 5 MB or smaller');
    }
    // Verify magic bytes so a renamed non-image can't be stored as an "image".
    const b = file.buffer;
    const isJpeg = b[0] === 0xff && b[1] === 0xd8;
    const isPng = b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
    const isWebp = b.slice(0, 4).toString('ascii') === 'RIFF' && b.slice(8, 12).toString('ascii') === 'WEBP';
    if (!isJpeg && !isPng && !isWebp) {
      throw new BadRequestException('The uploaded file is not a valid image');
    }
    const safeKey = ownerKey.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'img';
    const { publicUrl } = await this.uploadImageBuffer(
      file.buffer,
      `${safeKey}_${Date.now()}`,
      folder,
    );
    return publicUrl;
  }

  async deleteFile(filePath: string): Promise<void> {
    if (!filePath) return;
    try {
      await cloudinary.uploader.destroy(filePath, { resource_type: 'raw' });
      this.logger.log(`Rolled back / deleted storage file: ${filePath}`);
    } catch (error) {
      this.logger.warn(`Failed to delete storage file ${filePath}`, error);
    }
  }
}
