import { describe, expect, it } from 'vitest';
import {
  DEFAULT_A2UI_CATALOG,
  applyA2uiMessages,
  bindComponentProps,
  extractA2uiMessages,
  filterComponents,
  resolvePathBinding,
} from './a2ui-renderer';

describe('a2ui-renderer', () => {
  it('rejects components outside catalog', () => {
    const { accepted, rejected } = filterComponents(
      [
        { id: '1', component: 'Text', text: 'hi' },
        { id: '2', component: 'EvilScript' },
      ],
      DEFAULT_A2UI_CATALOG,
    );
    expect(accepted).toHaveLength(1);
    expect(accepted[0].component).toBe('Text');
    expect(rejected).toEqual(['EvilScript']);
  });

  it('applies createSurface and updateComponents', () => {
    const surfaces = applyA2uiMessages([
      {
        createSurface: {
          surfaceId: 's1',
          components: [
            { id: 'root', component: 'Column' },
            { id: 't', component: 'Text', text: 'a' },
          ],
        },
      },
      {
        updateComponents: {
          surfaceId: 's1',
          components: [{ id: 't', component: 'Text', text: 'b' }],
        },
      },
    ]);
    const s = surfaces.get('s1')!;
    expect(s.components.find((c) => c.id === 't')?.text).toBe('b');
    expect(s.dataModel).toEqual({});
  });

  it('applies updateDataModel and resolves @path', () => {
    const surfaces = applyA2uiMessages([
      {
        createSurface: {
          surfaceId: 's1',
          components: [{ id: 't', component: 'Text', text: '@path:/title' }],
        },
      },
      {
        updateDataModel: {
          surfaceId: 's1',
          path: '/title',
          value: 'Hello',
        },
      },
    ]);
    const s = surfaces.get('s1')!;
    expect(s.dataModel.title).toBe('Hello');
    expect(resolvePathBinding('@path:/title', s.dataModel)).toBe('Hello');
    const bound = bindComponentProps(s.components[0], s.dataModel);
    expect(bound.text).toBe('Hello');
  });

  it('extracts messages from CUSTOM value', () => {
    const msgs = extractA2uiMessages({
      messages: [{ createSurface: { surfaceId: 'x', components: [] } }],
    });
    expect(msgs).toHaveLength(1);
  });
});
