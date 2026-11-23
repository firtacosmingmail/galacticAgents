// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import ChatMarkdownView from './ChatMarkdownView.js';
import { ChatMarkdown } from './ChatMarkdown.js';
import { safeLink } from './safe-link.js';

afterEach(() => cleanup());

const MD = [
  '## Plan',
  '',
  'This is **bold** and `code`.',
  '',
  '- one',
  '- two',
  '',
  '| a | b |',
  '|---|---|',
  '| 1 | 2 |',
  '',
  '```ts',
  'const x = 1;',
  '```',
  '',
  '- [x] done',
].join('\n');

describe('an agent line as Markdown (P8-28)', () => {
  it('renders headings, emphasis, lists, tables, code blocks and task lists', () => {
    const { container } = render(<ChatMarkdownView text={MD} />);
    expect(container.querySelector('h2')?.textContent).toBe('Plan');
    expect(container.querySelector('strong')?.textContent).toBe('bold');
    expect(container.querySelectorAll('li').length).toBe(3);
    expect(container.querySelector('table td')?.textContent).toBe('1');
    expect(container.querySelector('pre code')?.textContent).toContain('const x = 1;');
    expect(container.querySelector('input[type="checkbox"]')).not.toBeNull();
  });

  it('puts a table and a code block in a box that scrolls sideways', () => {
    const { container } = render(<ChatMarkdownView text={MD} />);
    expect(container.querySelector('.md-scroll > table')).not.toBeNull();
    expect(container.querySelector('pre.md-scroll')).not.toBeNull();
  });

  it('never renders raw HTML', () => {
    const { container } = render(
      <ChatMarkdown
        text={'<script>alert(1)</script>\n\n<b>raw</b> and <img src="x" onerror="y">'}
      />,
    );
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('b')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
  });

  it('opens a safe link in a new tab and drops an unsafe one', () => {
    const { container } = render(
      <ChatMarkdownView text={'[site](https://example.com) and [bad](javascript:alert(1))'} />,
    );
    const links = container.querySelectorAll('a');
    expect(links.length).toBe(1);
    expect(links[0]?.getAttribute('href')).toBe('https://example.com/');
    expect(links[0]?.getAttribute('target')).toBe('_blank');
    expect(links[0]?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(container.textContent).toContain('bad');
  });

  it('never loads an image', () => {
    const { container } = render(<ChatMarkdownView text={'![chart](https://example.com/a.png)'} />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('[image: chart]');
  });

  it('keeps the shared link rule (decision 126)', () => {
    expect(safeLink('mailto:a@b.c')).toBe('mailto:a@b.c');
    expect(safeLink('data:text/html,x')).toBeUndefined();
    expect(safeLink('./other.md')).toBeUndefined();
  });
});

describe('the chat line wrapper (P8-28)', () => {
  it('shows the plain text until the renderer is loaded, then the Markdown', async () => {
    const { container } = render(<ChatMarkdown className="pnl-bubble" text={'**hi**'} />);
    expect(await screen.findByText('hi', { selector: 'strong' })).toBeTruthy();
    expect(container.querySelector('.pnl-bubble.chat-md')).not.toBeNull();
  });
});
