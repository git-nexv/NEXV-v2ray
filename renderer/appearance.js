'use strict';

// Apply the main process appearance before styles or the initial state request.
{
  const query = new URLSearchParams(location.search);
  const root = document.documentElement;
  root.classList.toggle('dark', query.get('dark') === '1');
  root.classList.toggle('rounded', query.get('rounded') === '1');
  if (query.get('platform') === 'darwin') {
    root.classList.add('mac');
    root.dataset.tint = query.get('tint') || 'graphite';
    root.dataset.depth = query.get('depth') || 'balanced';
  }
}
