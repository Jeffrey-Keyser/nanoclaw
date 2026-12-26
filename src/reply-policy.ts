/**
 * Whether an agent's closing text only reports on a message it already sent.
 *
 * Service events (arrivals, news, lessons) tell the agent to message the user,
 * which it does with send_message. Its closing text is then a receipt such as
 * "Acknowledgment sent." and would reach the user as a second message.
 *
 * When the user wrote any of the messages, send_message may have been a
 * progress update and the closing text is the answer, so it is delivered.
 */
export function isReceiptForSentMessage(run: {
  messageSent?: boolean;
  messageCount: number;
  agentEventCount: number;
}): boolean {
  return (
    run.messageSent === true &&
    run.agentEventCount > 0 &&
    run.agentEventCount === run.messageCount
  );
}
