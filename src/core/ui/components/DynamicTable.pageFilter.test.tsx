import React from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { DynamicTable } from './DynamicTable';

/**
 * The contract under test: a table showing ONE PAGE of a server-paginated
 * result must not present its column filters as a search over the dataset.
 *
 * Why this matters: on the voucher screens the pager reads the server `total`
 * while the filter row narrows only the ~25 rows in hand. A user typing a
 * reference sees three rows next to a pager claiming 240 — two different
 * questions, two different answers, no indication which is which. The filters
 * are still useful; they just have to say what they cover.
 */

interface Row {
  id: string;
  reference: string;
}

const rows: Row[] = [
  { id: '1', reference: 'PAPER-777' },
  { id: '2', reference: 'PAPER-888' },
];

const columns = [
  {
    key: 'reference',
    header: 'المرجع',
    render: (row: Row) => <span>{row.reference}</span>,
  },
];

function openFilters(): void {
  fireEvent.click(screen.getByTitle('فلترة') ?? screen.getByLabelText('فلترة'));
}

describe('DynamicTable — server-paginated page filters', () => {
  it('shows no page-scope notice while no filter is active', () => {
    const { container } = render(
      <DynamicTable
        tableKey="t.no-filter"
        data={rows}
        columns={columns}
        keyExtractor={(r) => r.id}
        serverPaginated
      />,
    );
    expect(container.textContent).not.toContain('الصفحة الحالية');
  });

  it('warns that the filter covers the page only, once a filter is typed', () => {
    const { container } = render(
      <DynamicTable
        tableKey="t.notice"
        data={rows}
        columns={columns}
        keyExtractor={(r) => r.id}
        serverPaginated
      />,
    );
    openFilters();
    const input = container.querySelector('input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'PAPER-777' } });

    expect(container.textContent).toContain('الصفحة الحالية فقط');
  });

  it('labels the filter input as page-scoped rather than generic', () => {
    const { container } = render(
      <DynamicTable
        tableKey="t.placeholder"
        data={rows}
        columns={columns}
        keyExtractor={(r) => r.id}
        serverPaginated
      />,
    );
    openFilters();
    const input = container.querySelector('input') as HTMLInputElement;
    expect(input.placeholder).toBe('هذه الصفحة');
  });

  it('stays a plain filter when the table owns its whole dataset', () => {
    const { container } = render(
      <DynamicTable
        tableKey="t.local"
        data={rows}
        columns={columns}
        keyExtractor={(r) => r.id}
      />,
    );
    openFilters();
    const input = container.querySelector('input') as HTMLInputElement;
    // No server involved, so the filter really does cover everything.
    expect(input.placeholder).toBe('فلترة');
    fireEvent.change(input, { target: { value: 'PAPER-777' } });
    expect(container.textContent).not.toContain('الصفحة الحالية');
  });

  it('still narrows the visible rows — the filters are not disabled', () => {
    const { container } = render(
      <DynamicTable
        tableKey="t.narrow"
        data={rows}
        columns={columns}
        keyExtractor={(r) => r.id}
        serverPaginated
      />,
    );
    openFilters();
    const input = container.querySelector('input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'PAPER-888' } });

    expect(container.textContent).toContain('PAPER-888');
    expect(container.textContent).not.toContain('PAPER-777');
  });
});
