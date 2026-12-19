import { arr, pick } from '../../fmt';
import { IconTile, PageHead, Panel, Section } from '../../ui';
import { deliveryText, intentTitle, messageIcon, useMessages } from './shared';

export function CandidateMessages() {
  const messages = useMessages();
  return (
    <main id="main" className="page">
      <PageHead title="Messages" meta="Result and admit-card news sent to you by SMS and WhatsApp, and how each message was delivered." />
      <Section title="Messages sent to you" id="messages" icon="bell">
        <Panel state={messages} what="Your messages">
          {(d) => {
            const list: any[] = arr(d, 'intents');
            if (!list.length) return <p className="muted small">No messages yet. Result and admit-card news arrives here and by SMS.</p>;
            return (
              <ul className="msgs">
                {list
                  .slice()
                  .reverse()
                  .map((n: any, i: number) => (
                    <li key={String(pick(n, 'id') ?? i)}>
                      <IconTile name={messageIcon(n)} />
                      <div className="stack" style={{ gap: 2 }}>
                        <strong>{intentTitle(n)}</strong>
                        <span className="muted small">{deliveryText(n)}</span>
                      </div>
                    </li>
                  ))}
              </ul>
            );
          }}
        </Panel>
        <p className="hint">Each message is sent at most once on each channel. If SMS is not delivered in 10 minutes, it goes on WhatsApp.</p>
      </Section>
    </main>
  );
}
