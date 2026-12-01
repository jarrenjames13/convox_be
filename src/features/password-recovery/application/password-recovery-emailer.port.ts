export const PASSWORD_RECOVERY_EMAILER = Symbol('PASSWORD_RECOVERY_EMAILER');

export interface PasswordRecoveryEmailer {
  /** Return false when delivery is unavailable; never log the reset URL. */
  sendPasswordReset(input: {
    to: string;
    resetToken: string;
    expiresAt: Date;
  }): Promise<boolean>;
}
