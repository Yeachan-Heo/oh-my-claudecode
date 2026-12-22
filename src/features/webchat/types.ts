/** A refusal or a failure of `omc webchat`. The message is shown to the user as it is. */
export class WebchatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebchatError';
  }
}
