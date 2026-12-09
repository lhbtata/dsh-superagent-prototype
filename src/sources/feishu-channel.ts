/** Feishu outbound channel: posts threaded bot replies and constructs chat deep links. */
import type { OutboundMessage } from '../core/index.ts'
import { CliError } from '../infra/commands.ts'
import { checkedImText } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import type { ChannelLink, ChannelLinks } from './kind.ts'
import { feishuTriggerId } from './feishu-trigger.ts'

/** Feishu or Lark AppLink that opens a chat; used when the message's own link was not delivered with the event. */
export const feishuChatLink = (brand: 'feishu' | 'lark', chatId: string): string =>
  `https://applink.${brand === 'lark' ? 'larksuite.com' : 'feishu.cn'}/client/chat/open?openChatId=${encodeURIComponent(chatId)}`
/**
 * True when Feishu permanently rejects a reply because the target message was recalled, withdrawn, or not found.
 * Only a Feishu response carrying one of these error codes means the target message is gone; timeouts or crashes do not.
 */
const gone = (error: unknown): boolean => error instanceof CliError && error.code !== undefined && (error.code === 230011
  || /withdrawn/i.test(error.message) || (Math.floor(error.code / 100) === 2300 && /not found/i.test(error.message)))
/**
 * True when Feishu refuses a threaded reply because the target message cannot take one, such as a message sent in a direct chat.
 * The message still accepts a plain reply, so delivery continues with the next mode.
 */
const threadUnsupported = (error: unknown): boolean => error instanceof CliError
  && (error.code === 230001 || /not support reply_in_thread/i.test(error.message))
  && !gone(error)
/**
 * Posts a bot reply to Feishu, falling back when the conversation refuses the delivery mode.
 * A threaded reply is tried first; a message that cannot take one is answered with a plain reply, then with a chat message.
 * Feishu keeps at most one reply per idempotency key, so every mode uses its own key.
 * Returns `gone` when the conversation can never receive the message; every other failure is raised so the Outbox retries it
 * under its attempt cap.
 */
export async function sendFeishu(host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const messageId = message.channel.address.messageId
  if (!messageId) throw new Error('Missing Feishu reply target')
  const text = checkedImText(message.text)
  const chatId = message.channel.address.chatId
  const modes = [
    { key: message.id, args: ['im', '+messages-reply', '--message-id', messageId, '--markdown', text, '--reply-in-thread'] },
    { key: `${message.id}-plain`, args: ['im', '+messages-reply', '--message-id', messageId, '--markdown', text] },
    ...chatId ? [{ key: `${message.id}-chat`, args: ['im', '+messages-send', '--chat-id', chatId, '--markdown', text] }] : [],
  ]
  for (const [index, mode] of modes.entries()) {
    try { await host.commands.lark([...mode.args, '--idempotency-key', mode.key]); return 'sent' }
    catch (error) {
      if (gone(error)) return 'gone'
      // Only a refused threaded reply falls back; every other failure keeps its own handling.
      if (threadUnsupported(error) && index < modes.length - 1) continue
      // Everything else stays retryable, including coded refusals such as a missing bot membership or a rate limit;
      // the Outbox caps the attempts so a message never retries forever.
      throw error
    }
  }
  return 'gone'
}
/** Fallback chat link on the bot's brand; the message's own deep link on its Trigger is preferred when available. */
export const feishuLink = (address: Record<string, string>, links: ChannelLinks): ChannelLink => ({
  url: feishuChatLink(links.feishu?.brand ?? 'feishu', address.chatId ?? ''), label: { zh: '飞书消息', en: 'Feishu message' },
  ...address.messageId ? { triggerId: feishuTriggerId(address.messageId) } : {},
})
