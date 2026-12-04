import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  PutCommand,
  GetCommand,
  QueryCommand,
  DeleteCommand,
  UpdateCommand,
  ScanCommand,
} from "@aws-sdk/lib-dynamodb";

// Initialize DynamoDB Client
const client = new DynamoDBClient({
  region: process.env.AWS_REGION || "us-east-1",
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID || "",
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || "",
  },
});

// Create Document Client for easier operations
export const dynamoDb = DynamoDBDocumentClient.from(client);

// Table name helpers
const TABLE_PREFIX = process.env.DYNAMODB_TABLE_PREFIX || "email-genie";

export const TABLES = {
  GMAIL_ACCOUNTS: `${TABLE_PREFIX}-gmail-accounts`,
  CATEGORIZATION_RULES: `${TABLE_PREFIX}-categorization-rules`,
  EMAIL_LOGS: `${TABLE_PREFIX}-email-logs`,
  BLOCKED_SENDERS: `${TABLE_PREFIX}-blocked-senders`,
  FINANCIAL_ATTACHMENTS: `${TABLE_PREFIX}-financial-attachments`,
};

// Type definitions
export interface GmailAccount {
  pk: string; // USER#userId
  sk: string; // ACCOUNT#accountId
  accountId: string;
  userId: string;
  email: string;
  accessToken: string;
  refreshToken: string;
  tokenExpiry: number;
  lastEmailCheck?: number;
  syncErrorNotifiedAt?: string; // ISO timestamp of last sync error notification, cleared on success
  syncError?: string; // Message from the most recent poll failure, cleared on success
  syncErrorAt?: string; // ISO timestamp of that failure
  createdAt: string;
  updatedAt: string;
}

export interface CategorizationRule {
  pk: string; // USER#userId (global rules)
  sk: string; // RULE#ruleId
  ruleId: string;
  userId: string;
  accountIds: string[]; // Array of account IDs this rule applies to
  name: string;
  type: "AI" | "condition" | "hybrid";
  conditions?: {
    senderEmail?: string[];
    senderDomain?: string[];
    subjectContains?: string[];
    bodyContains?: string[];
  };
  actions: {
    markImportant?: boolean;
    pinConversation?: boolean;
    skipInbox?: boolean;
    markReadAndLabel?: boolean;
    markAsRead?: boolean;
    applyLabels?: string[];
    blockAndUnsubscribe?: boolean;
  };
  aiPrompt?: string;
  priority: number;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface EmailLog {
  pk: string; // ACCOUNT#accountId#date
  sk: string; // EMAIL#emailId#timestamp
  accountId: string;
  messageId: string;
  emailId: string;
  sender: string;
  subject: string;
  body?: string; // Email body or snippet
  snippet?: string; // Email snippet
  appliedActions: string[];
  ruleMatched?: string;
  categorization?: string;
  processedAt: string;
  ttl: number; // Unix timestamp for TTL
}

export interface JobStatus {
  pk: string; // JOB#GLOBAL
  sk: string; // STATUS
  lastRunAt: string;
  status: "success" | "partial" | "error" | "running";
  processedCount: number;
  errorCount: number;
  aiFailureCount?: number; // Emails that fell back to rule matching because the AI call failed
  message?: string;
  updatedAt: string;
}

export interface BlockedSender {
  pk: string; // USER#userId#ACCOUNT#accountId
  sk: string; // BLOCKED#senderEmail
  userId: string;
  accountId: string;
  senderEmail: string;
  senderDomain: string;
  blockedAt: string;
  ruleId?: string;
  ruleName?: string;
  unsubscribeMethod?: string;
  gmailFilterId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface FinancialAttachment {
  pk: string; // ACCOUNT#{accountId}
  sk: string; // ATTACHMENT#{timestamp}#{attachmentId}
  gsi1pk: string; // USER#{userId}
  gsi1sk: string; // ATTACHMENT#{timestamp}#{attachmentId}
  attachmentId: string;
  accountId: string;
  userId: string;
  emailMessageId: string;
  emailSubject: string;
  emailFrom: string;
  emailTo: string;
  emailDate: string;
  emailBody: string;
  emailSnippet: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  s3Key: string;
  financialDocumentType: string;
  description: string;
  uploadedAt: string;
}

// Helper functions for Gmail Accounts
export async function createGmailAccount(account: Omit<GmailAccount, "pk" | "sk" | "createdAt" | "updatedAt">) {
  const now = new Date().toISOString();
  const item: GmailAccount = {
    ...account,
    pk: `USER#${account.userId}`,
    sk: `ACCOUNT#${account.accountId}`,
    lastEmailCheck: account.lastEmailCheck ?? undefined,
    createdAt: now,
    updatedAt: now,
  };

  await dynamoDb.send(
    new PutCommand({
      TableName: TABLES.GMAIL_ACCOUNTS,
      Item: item,
    })
  );

  return item;
}

export async function getGmailAccount(userId: string, accountId: string): Promise<GmailAccount | null> {
  const result = await dynamoDb.send(
    new GetCommand({
      TableName: TABLES.GMAIL_ACCOUNTS,
      Key: {
        pk: `USER#${userId}`,
        sk: `ACCOUNT#${accountId}`,
      },
    })
  );

  return (result.Item as GmailAccount) || null;
}

export async function listGmailAccounts(userId: string): Promise<GmailAccount[]> {
  const result = await dynamoDb.send(
    new QueryCommand({
      TableName: TABLES.GMAIL_ACCOUNTS,
      KeyConditionExpression: "pk = :pk",
      ExpressionAttributeValues: {
        ":pk": `USER#${userId}`,
      },
    })
  );

  return (result.Items as GmailAccount[]) || [];
}

// Find an existing account for this user by email (case-insensitive), so a
// reconnect (e.g. after a password change invalidates tokens) can update the
// same accountId in place instead of minting a new one and orphaning any
// CategorizationRule.accountIds that reference the original account.
export async function findGmailAccountByEmail(
  userId: string,
  email: string
): Promise<GmailAccount | null> {
  const accounts = await listGmailAccounts(userId);
  const normalized = email.toLowerCase();
  return accounts.find((account) => account.email.toLowerCase() === normalized) || null;
}

export async function updateGmailAccountTokens(
  userId: string,
  accountId: string,
  accessToken: string,
  refreshToken: string,
  tokenExpiry: number
) {
  await dynamoDb.send(
    new UpdateCommand({
      TableName: TABLES.GMAIL_ACCOUNTS,
      Key: {
        pk: `USER#${userId}`,
        sk: `ACCOUNT#${accountId}`,
      },
      UpdateExpression: "SET accessToken = :at, refreshToken = :rt, tokenExpiry = :te, updatedAt = :ua",
      ExpressionAttributeValues: {
        ":at": accessToken,
        ":rt": refreshToken,
        ":te": tokenExpiry,
        ":ua": new Date().toISOString(),
      },
    })
  );
}

export async function updateGmailAccountLastCheck(
  userId: string,
  accountId: string,
  lastEmailCheck: number
) {
  await dynamoDb.send(
    new UpdateCommand({
      TableName: TABLES.GMAIL_ACCOUNTS,
      Key: {
        pk: `USER#${userId}`,
        sk: `ACCOUNT#${accountId}`,
      },
      UpdateExpression: "SET lastEmailCheck = :lec, updatedAt = :ua",
      ExpressionAttributeValues: {
        ":lec": lastEmailCheck,
        ":ua": new Date().toISOString(),
      },
    })
  );
}

export async function markAccountSyncErrorNotified(userId: string, accountId: string) {
  await dynamoDb.send(
    new UpdateCommand({
      TableName: TABLES.GMAIL_ACCOUNTS,
      Key: {
        pk: `USER#${userId}`,
        sk: `ACCOUNT#${accountId}`,
      },
      UpdateExpression: "SET syncErrorNotifiedAt = :t, updatedAt = :ua",
      ExpressionAttributeValues: {
        ":t": new Date().toISOString(),
        ":ua": new Date().toISOString(),
      },
    })
  );
}

// Record why a poll failed so the dashboard can show it, independently of the
// one-shot email notification tracked by syncErrorNotifiedAt.
export async function recordAccountSyncError(
  userId: string,
  accountId: string,
  message: string
) {
  const now = new Date().toISOString();
  await dynamoDb.send(
    new UpdateCommand({
      TableName: TABLES.GMAIL_ACCOUNTS,
      Key: {
        pk: `USER#${userId}`,
        sk: `ACCOUNT#${accountId}`,
      },
      UpdateExpression: "SET syncError = :e, syncErrorAt = :t, updatedAt = :ua",
      ExpressionAttributeValues: {
        ":e": message.slice(0, 500),
        ":t": now,
        ":ua": now,
      },
    })
  );
}

export async function clearAccountSyncError(userId: string, accountId: string) {
  await dynamoDb.send(
    new UpdateCommand({
      TableName: TABLES.GMAIL_ACCOUNTS,
      Key: {
        pk: `USER#${userId}`,
        sk: `ACCOUNT#${accountId}`,
      },
      UpdateExpression:
        "REMOVE syncErrorNotifiedAt, syncError, syncErrorAt SET updatedAt = :ua",
      ExpressionAttributeValues: {
        ":ua": new Date().toISOString(),
      },
    })
  );
}

export async function deleteGmailAccount(userId: string, accountId: string) {
  await dynamoDb.send(
    new DeleteCommand({
      TableName: TABLES.GMAIL_ACCOUNTS,
      Key: {
        pk: `USER#${userId}`,
        sk: `ACCOUNT#${accountId}`,
      },
    })
  );
}

export async function setJobStatus(status: Omit<JobStatus, "pk" | "sk" | "updatedAt">) {
  const now = new Date().toISOString();
  const item: JobStatus = {
    ...status,
    pk: "JOB#GLOBAL",
    sk: "STATUS",
    updatedAt: now,
  };

  await dynamoDb.send(
    new PutCommand({
      TableName: TABLES.GMAIL_ACCOUNTS,
      Item: item,
    })
  );

  return item;
}

export async function getJobStatus(): Promise<JobStatus | null> {
  const result = await dynamoDb.send(
    new GetCommand({
      TableName: TABLES.GMAIL_ACCOUNTS,
      Key: {
        pk: "JOB#GLOBAL",
        sk: "STATUS",
      },
    })
  );

  return (result.Item as JobStatus) || null;
}

// Helper functions for Categorization Rules
export async function createCategorizationRule(
  rule: Omit<CategorizationRule, "pk" | "sk" | "createdAt" | "updatedAt">
) {
  const now = new Date().toISOString();
  const item: CategorizationRule = {
    ...rule,
    pk: `USER#${rule.userId}`,
    sk: `RULE#${rule.ruleId}`,
    createdAt: now,
    updatedAt: now,
  };

  await dynamoDb.send(
    new PutCommand({
      TableName: TABLES.CATEGORIZATION_RULES,
      Item: item,
    })
  );

  return item;
}

export async function getCategorizationRule(userId: string, ruleId: string): Promise<CategorizationRule | null> {
  const result = await dynamoDb.send(
    new GetCommand({
      TableName: TABLES.CATEGORIZATION_RULES,
      Key: {
        pk: `USER#${userId}`,
        sk: `RULE#${ruleId}`,
      },
    })
  );

  return (result.Item as CategorizationRule) || null;
}

// List all rules for a user, optionally filtered by accountId
export async function listCategorizationRules(
  userId: string, 
  accountId?: string
): Promise<CategorizationRule[]> {
  const result = await dynamoDb.send(
    new QueryCommand({
      TableName: TABLES.CATEGORIZATION_RULES,
      KeyConditionExpression: "pk = :pk",
      ExpressionAttributeValues: {
        ":pk": `USER#${userId}`,
      },
    })
  );

  let rules = (result.Items as CategorizationRule[]) || [];
  
  // Filter by accountId if provided (rules that apply to this account)
  if (accountId) {
    rules = rules.filter(rule => rule.accountIds.includes(accountId));
  }
  
  // Sort by priority. Rules sharing a priority would otherwise resolve in whatever
  // order DynamoDB returned them, making the winning rule vary between runs, so
  // ruleId breaks the tie to keep ordering stable.
  return rules.sort(
    (a, b) => a.priority - b.priority || a.ruleId.localeCompare(b.ruleId)
  );
}

export async function updateCategorizationRule(
  userId: string,
  ruleId: string,
  updates: Partial<Omit<CategorizationRule, "pk" | "sk" | "ruleId" | "userId" | "createdAt">>
) {
  const updateExpressions: string[] = [];
  const expressionAttributeValues: Record<string, unknown> = {};
  const expressionAttributeNames: Record<string, string> = {};

  Object.entries(updates).forEach(([key, value]) => {
    if (value !== undefined) {
      updateExpressions.push(`#${key} = :${key}`);
      expressionAttributeValues[`:${key}`] = value;
      expressionAttributeNames[`#${key}`] = key;
    }
  });

  updateExpressions.push("#updatedAt = :updatedAt");
  expressionAttributeValues[":updatedAt"] = new Date().toISOString();
  expressionAttributeNames["#updatedAt"] = "updatedAt";

  await dynamoDb.send(
    new UpdateCommand({
      TableName: TABLES.CATEGORIZATION_RULES,
      Key: {
        pk: `USER#${userId}`,
        sk: `RULE#${ruleId}`,
      },
      UpdateExpression: `SET ${updateExpressions.join(", ")}`,
      ExpressionAttributeValues: expressionAttributeValues,
      ExpressionAttributeNames: expressionAttributeNames,
    })
  );
}

export async function deleteCategorizationRule(userId: string, ruleId: string) {
  await dynamoDb.send(
    new DeleteCommand({
      TableName: TABLES.CATEGORIZATION_RULES,
      Key: {
        pk: `USER#${userId}`,
        sk: `RULE#${ruleId}`,
      },
    })
  );
}

// Helper functions for Email Logs
export async function createEmailLog(log: Omit<EmailLog, "pk" | "sk" | "ttl">) {
  const date = new Date(log.processedAt).toISOString().split("T")[0]; // YYYY-MM-DD
  const timestamp = new Date(log.processedAt).getTime();
  const ttl = Math.floor(Date.now() / 1000) + 90 * 24 * 60 * 60; // 90 days from now

  const item: EmailLog = {
    ...log,
    pk: `ACCOUNT#${log.accountId}#${date}`,
    sk: `EMAIL#${log.emailId}#${timestamp}`,
    ttl,
  };

  await dynamoDb.send(
    new PutCommand({
      TableName: TABLES.EMAIL_LOGS,
      Item: item,
    })
  );

  return item;
}

export async function listEmailLogs(accountId: string, date?: string): Promise<EmailLog[]> {
  const targetDate = date || new Date().toISOString().split("T")[0];

  const result = await dynamoDb.send(
    new QueryCommand({
      TableName: TABLES.EMAIL_LOGS,
      KeyConditionExpression: "pk = :pk",
      ExpressionAttributeValues: {
        ":pk": `ACCOUNT#${accountId}#${targetDate}`,
      },
    })
  );

  return (result.Items as EmailLog[]) || [];
}

// Message IDs already logged for an account, so the poller does not re-categorize
// them. pollAccountForEmails deliberately re-fetches a 30s overlap window to avoid
// missing edge cases, which at a 2-minute cadence means ~25% of messages come back
// a second time. Projects only messageId to keep this cheap enough to run every cycle.
export async function listProcessedMessageIds(
  accountId: string,
  days: number = 2
): Promise<Set<string>> {
  const ids = new Set<string>();
  const today = new Date();

  for (let i = 0; i < days; i++) {
    const date = new Date(today);
    date.setDate(date.getDate() - i);
    const dateStr = date.toISOString().split("T")[0];

    const result = await dynamoDb.send(
      new QueryCommand({
        TableName: TABLES.EMAIL_LOGS,
        KeyConditionExpression: "pk = :pk",
        ExpressionAttributeValues: { ":pk": `ACCOUNT#${accountId}#${dateStr}` },
        ProjectionExpression: "messageId",
      })
    );

    for (const item of result.Items ?? []) {
      const messageId = (item as { messageId?: string }).messageId;
      if (messageId) ids.add(messageId);
    }
  }

  return ids;
}

export async function getRecentEmailLogs(accountId: string, days: number = 7): Promise<EmailLog[]> {
  const logs: EmailLog[] = [];
  const today = new Date();

  for (let i = 0; i < days; i++) {
    const date = new Date(today);
    date.setDate(date.getDate() - i);
    const dateStr = date.toISOString().split("T")[0];

    const dayLogs = await listEmailLogs(accountId, dateStr);
    logs.push(...dayLogs);
  }

  return logs.sort((a, b) => new Date(b.processedAt).getTime() - new Date(a.processedAt).getTime());
}

// Helper functions for Blocked Senders
export async function createBlockedSender(
  sender: Omit<BlockedSender, "pk" | "sk" | "createdAt" | "updatedAt">
) {
  const now = new Date().toISOString();
  const item: BlockedSender = {
    ...sender,
    pk: `USER#${sender.userId}#ACCOUNT#${sender.accountId}`,
    sk: `BLOCKED#${sender.senderEmail}`,
    createdAt: now,
    updatedAt: now,
  };

  await dynamoDb.send(
    new PutCommand({
      TableName: TABLES.BLOCKED_SENDERS,
      Item: item,
    })
  );

  return item;
}

export async function getBlockedSender(
  userId: string,
  accountId: string,
  senderEmail: string
): Promise<BlockedSender | null> {
  const result = await dynamoDb.send(
    new GetCommand({
      TableName: TABLES.BLOCKED_SENDERS,
      Key: {
        pk: `USER#${userId}#ACCOUNT#${accountId}`,
        sk: `BLOCKED#${senderEmail}`,
      },
    })
  );

  return (result.Item as BlockedSender) || null;
}

export async function listBlockedSenders(
  userId: string,
  accountId?: string
): Promise<BlockedSender[]> {
  if (accountId) {
    // List blocked senders for a specific account
    const result = await dynamoDb.send(
      new QueryCommand({
        TableName: TABLES.BLOCKED_SENDERS,
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :sk)",
        ExpressionAttributeValues: {
          ":pk": `USER#${userId}#ACCOUNT#${accountId}`,
          ":sk": "BLOCKED#",
        },
      })
    );
    return (result.Items as BlockedSender[]) || [];
  } else {
    // List all blocked senders for all accounts of a user
    const result = await dynamoDb.send(
      new QueryCommand({
        TableName: TABLES.BLOCKED_SENDERS,
        KeyConditionExpression: "begins_with(pk, :pk)",
        ExpressionAttributeValues: {
          ":pk": `USER#${userId}#ACCOUNT#`,
        },
      })
    );
    return (result.Items as BlockedSender[]) || [];
  }
}

export async function deleteBlockedSender(
  userId: string,
  accountId: string,
  senderEmail: string
) {
  await dynamoDb.send(
    new DeleteCommand({
      TableName: TABLES.BLOCKED_SENDERS,
      Key: {
        pk: `USER#${userId}#ACCOUNT#${accountId}`,
        sk: `BLOCKED#${senderEmail}`,
      },
    })
  );
}

// Helper functions for Financial Attachments
export async function createFinancialAttachment(
  attachment: Omit<FinancialAttachment, "pk" | "sk" | "gsi1pk" | "gsi1sk">
): Promise<FinancialAttachment> {
  const timestamp = new Date(attachment.uploadedAt).getTime();
  const skValue = `ATTACHMENT#${timestamp}#${attachment.attachmentId}`;

  const item: FinancialAttachment = {
    ...attachment,
    pk: `ACCOUNT#${attachment.accountId}`,
    sk: skValue,
    gsi1pk: `USER#${attachment.userId}`,
    gsi1sk: skValue,
  };

  await dynamoDb.send(
    new PutCommand({
      TableName: TABLES.FINANCIAL_ATTACHMENTS,
      Item: item,
    })
  );

  return item;
}

export async function getFinancialAttachment(
  accountId: string,
  attachmentId: string,
  uploadedAt: string
): Promise<FinancialAttachment | null> {
  const timestamp = new Date(uploadedAt).getTime();

  const result = await dynamoDb.send(
    new GetCommand({
      TableName: TABLES.FINANCIAL_ATTACHMENTS,
      Key: {
        pk: `ACCOUNT#${accountId}`,
        sk: `ATTACHMENT#${timestamp}#${attachmentId}`,
      },
    })
  );

  return (result.Item as FinancialAttachment) || null;
}

export async function listFinancialAttachmentsByUser(
  userId: string,
  filters?: {
    documentType?: string;
    search?: string;
    sender?: string;
    receiver?: string;
  }
): Promise<FinancialAttachment[]> {
  // Use GSI1 to query by user
  const expressionAttributeValues: Record<string, unknown> = {
    ":pk": `USER#${userId}`,
  };
  const filterExpressions: string[] = [];

  if (filters?.documentType && filters.documentType !== "all") {
    filterExpressions.push("financialDocumentType = :docType");
    expressionAttributeValues[":docType"] = filters.documentType;
  }

  if (filters?.search) {
    filterExpressions.push("contains(description, :search)");
    expressionAttributeValues[":search"] = filters.search;
  }

  if (filters?.sender) {
    filterExpressions.push("contains(emailFrom, :sender)");
    expressionAttributeValues[":sender"] = filters.sender;
  }

  if (filters?.receiver) {
    filterExpressions.push("contains(emailTo, :receiver)");
    expressionAttributeValues[":receiver"] = filters.receiver;
  }

  const result = await dynamoDb.send(
    new QueryCommand({
      TableName: TABLES.FINANCIAL_ATTACHMENTS,
      IndexName: "GSI1",
      KeyConditionExpression: "gsi1pk = :pk",
      FilterExpression: filterExpressions.length > 0 ? filterExpressions.join(" AND ") : undefined,
      ExpressionAttributeValues: expressionAttributeValues,
      ScanIndexForward: false, // newest first
    })
  );

  return (result.Items as FinancialAttachment[]) || [];
}

export async function findFinancialAttachmentByMessageAndFile(
  accountId: string,
  emailMessageId: string,
  fileName: string
): Promise<FinancialAttachment | null> {
  const result = await dynamoDb.send(
    new QueryCommand({
      TableName: TABLES.FINANCIAL_ATTACHMENTS,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :skPrefix)",
      FilterExpression: "emailMessageId = :msgId AND fileName = :fn",
      ExpressionAttributeValues: {
        ":pk": `ACCOUNT#${accountId}`,
        ":skPrefix": "ATTACHMENT#",
        ":msgId": emailMessageId,
        ":fn": fileName,
      },
    })
  );

  const items = (result.Items as FinancialAttachment[]) || [];
  return items.length > 0 ? items[0] : null;
}
