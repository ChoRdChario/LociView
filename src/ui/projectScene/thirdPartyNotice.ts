/** Candidate-only link: no fetch or new application screen; work stays open. */
export function appendThirdPartyNotice(document: Document, parent: HTMLElement): void {
  if (!['project-scene-desktop', 'project-scene-offline'].includes(import.meta.env.MODE)) return;
  const link = document.createElement('a');
  link.textContent = '第三者ソフトウェアの通知';
  link.href = `${import.meta.env.BASE_URL}third-party/THIRD_PARTY_NOTICES.txt`;
  link.target = '_blank'; link.rel = 'noopener';
  link.title = '別のタブで開きます';
  link.className = 'lv-third-party-notice';
  parent.append(link);
}
