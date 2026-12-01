import { ApiProperty } from '@nestjs/swagger';

/** Stable application and framework error codes returned by the HTTP filter. */
export enum ApiErrorCode {
  AgentNotAssignedToPage = 'AGENT_NOT_ASSIGNED_TO_PAGE',
  AgentNotFound = 'AGENT_NOT_FOUND',
  ConversationAlreadyResolved = 'CONVERSATION_ALREADY_RESOLVED',
  ConversationNotAssigned = 'CONVERSATION_NOT_ASSIGNED',
  ConversationNotFound = 'CONVERSATION_NOT_FOUND',
  EmailAlreadyExists = 'EMAIL_ALREADY_EXISTS',
  FacebookPageNotConfigured = 'FACEBOOK_PAGE_NOT_CONFIGURED',
  FacebookPageNotFound = 'FACEBOOK_PAGE_NOT_FOUND',
  FacebookPageAlreadyConfigured = 'FACEBOOK_PAGE_ALREADY_CONFIGURED',
  FacebookPageConnectionCheckFailed = 'FACEBOOK_PAGE_CONNECTION_CHECK_FAILED',
  FacebookPageConfigurationNotReady = 'FACEBOOK_PAGE_CONFIGURATION_NOT_READY',
  HumanAgentConfirmationRequired = 'HUMAN_AGENT_CONFIRMATION_REQUIRED',
  InvalidFacebookPageConfiguration = 'INVALID_FACEBOOK_PAGE_CONFIGURATION',
  FacebookSendFailed = 'FACEBOOK_SEND_FAILED',
  FacebookWebhookSignatureInvalid = 'FACEBOOK_WEBHOOK_SIGNATURE_INVALID',
  FacebookWebhookVerificationFailed = 'FACEBOOK_WEBHOOK_VERIFICATION_FAILED',
  Forbidden = 'FORBIDDEN',
  InternalServerError = 'INTERNAL_SERVER_ERROR',
  InvalidConversationStatusTransition = 'INVALID_CONVERSATION_STATUS_TRANSITION',
  InvalidConversationStartDate = 'INVALID_CONVERSATION_START_DATE',
  InvalidConversationTimeZone = 'INVALID_CONVERSATION_TIME_ZONE',
  InvalidMessageCursor = 'INVALID_MESSAGE_CURSOR',
  InvalidMetaWebhookPayload = 'INVALID_META_WEBHOOK_PAYLOAD',
  NotFound = 'NOT_FOUND',
  PageBackfillConfirmationRequired = 'PAGE_BACKFILL_CONFIRMATION_REQUIRED',
  PageCredentialVaultUnavailable = 'PAGE_CREDENTIAL_VAULT_UNAVAILABLE',
  RateLimited = 'RATE_LIMITED',
  RefreshTokenReused = 'REFRESH_TOKEN_REUSED',
  ServiceNotReady = 'SERVICE_NOT_READY',
  ServiceUnavailable = 'SERVICE_UNAVAILABLE',
  Unauthorized = 'UNAUTHORIZED',
  UpstreamError = 'UPSTREAM_ERROR',
  UserNotFound = 'USER_NOT_FOUND',
  ValidationError = 'VALIDATION_ERROR',
}

export class ApiErrorDto {
  @ApiProperty({ enum: ApiErrorCode, enumName: 'ApiErrorCode' })
  code!: ApiErrorCode;

  @ApiProperty({ example: 'The requested resource was not found.' })
  message!: string;

  @ApiProperty({
    type: 'object',
    nullable: true,
    additionalProperties: true,
    description:
      'Optional structured details. Null when no safe details exist.',
  })
  details!: Record<string, unknown> | null;
}

export class ApiErrorResponseDto {
  @ApiProperty({ type: ApiErrorDto })
  error!: ApiErrorDto;
}
