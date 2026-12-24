-- Terminal status for messages whose expiresAt passed before delivery
ALTER TYPE "message_status" ADD VALUE IF NOT EXISTS 'expired';
