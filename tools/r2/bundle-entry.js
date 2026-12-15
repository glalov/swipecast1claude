// Re-exports only what CastSlate's R2 code uses, so the bundle stays small.
const s3 = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
module.exports = {
  S3Client: s3.S3Client,
  PutObjectCommand: s3.PutObjectCommand,
  GetObjectCommand: s3.GetObjectCommand,
  HeadObjectCommand: s3.HeadObjectCommand,
  DeleteObjectsCommand: s3.DeleteObjectsCommand,
  ListObjectsV2Command: s3.ListObjectsV2Command,
  getSignedUrl,
  VERSION: "client-s3 " + require("@aws-sdk/client-s3/package.json").version,
};
