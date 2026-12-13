export function staffPageFixture(items: unknown[]) {
  return { items, total: items.length, pageCursor: 'synthetic.page-one', nextCursor: null, asOf: '2026-10-01T12:00:00.000000Z' };
}

export function privateListFixture(path: string, response: unknown) {
  if (path === '/orders/review' && response && typeof response === 'object' && 'items' in response && Array.isArray(response.items)) {
    const counts = new Map<string, number>();
    for (const item of response.items) {
      if (item && typeof item === 'object' && 'status' in item && typeof item.status === 'string') counts.set(item.status, (counts.get(item.status) ?? 0) + 1);
    }
    return { ...staffPageFixture(response.items), summary: { sales: response.items.length, statuses: [...counts].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([status, count]) => ({ status, count })) } };
  }
  if (!['/products', '/orders', '/inventory/movements', '/inventory/issues', '/audit'].includes(path)) return response;
  if (response && typeof response === 'object' && 'items' in response && Array.isArray(response.items)) return staffPageFixture(response.items);
  return response;
}
