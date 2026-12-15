import { describe, expect, it } from 'vitest'
import type {
  ContextGraph,
  ContextGraphEdge,
  ContextGraphNode,
} from '../src-client/context-types.ts'
import {
  exploreGraph,
  graphNeighborhood,
  graphNodeLinks,
  nextSearchMatch,
  projectGraph,
  projectLocalGraph,
  shortestGraphPath,
} from '../src-client/graph-exploration.ts'

function graph(
  nodes: ContextGraphNode[],
  edges: ContextGraphEdge[] = [],
): ContextGraph {
  return {
    nodes,
    edges,
    stats: {
      nodeCount: nodes.length,
      edgeCount: edges.length,
      truncated: false,
    },
  }
}

describe('context graph exploration', () => {
  it('keeps a complete 1000-node graph when no visual filter is active', () => {
    const input = graph(
      Array.from({ length: 1000 }, (_, index) => ({
        id: `memory-${index}`,
        type: 'memory',
        layer: 'semantic',
        label: `Memory ${index}`,
        scopeId: 'workspace:a',
      })),
    )

    const result = exploreGraph(input, {})

    expect(result.nodes).toHaveLength(1000)
    expect(result.matchedNodeIds).toHaveLength(1000)
    expect(result.hiddenNodeCount).toBe(0)
    expect(result.hiddenEdgeCount).toBe(0)
  })

  it('filters by node type, relation type, origin and scope without dangling edges', () => {
    const input = graph(
      [
        { id: 'a', type: 'memory', label: 'Alpha', scopeId: 'one' },
        { id: 'b', type: 'entity', label: 'Beta', scopeId: 'one' },
        { id: 'c', type: 'entity', label: 'Gamma', scopeId: 'two', legacy: true },
      ],
      [
        { id: 'ab', source: 'a', target: 'b', type: 'mentions' },
        { id: 'bc', source: 'b', target: 'c', type: 'depends_on' },
      ],
    )

    const result = exploreGraph(input, {
      nodeTypes: new Set(['memory', 'entity']),
      edgeTypes: new Set(['mentions']),
      origin: 'current',
      scopeIds: new Set(['one']),
    })

    expect(result.nodes.map(node => node.id)).toEqual(['a', 'b'])
    expect(result.edges.map(edge => edge.id)).toEqual(['ab'])
    expect(
      result.edges.every(edge =>
        result.nodes.some(
          node => node.id === edge.source || node.id === edge.target,
        ),
      ),
    ).toBe(true)
  })

  it('keeps direct search hits plus their visible one-hop context', () => {
    const input = graph(
      [
        { id: 'a', type: 'memory', label: 'Release Alpha', scopeId: 'one' },
        { id: 'b', type: 'entity', label: 'Gateway', scopeId: 'one' },
        { id: 'c', type: 'entity', label: 'Unrelated', scopeId: 'one' },
      ],
      [{ id: 'ab', source: 'a', target: 'b', type: 'mentions' }],
    )

    const result = exploreGraph(input, { query: 'alpha' })

    expect(result.matchedNodeIds).toEqual(['a'])
    expect(result.nodes.map(node => node.id)).toEqual(['a', 'b'])
    expect(result.edges.map(edge => edge.id)).toEqual(['ab'])
  })

  it('computes neighborhoods and the shortest selectable relationship path', () => {
    const input = graph(
      ['a', 'b', 'c', 'd'].map(id => ({
        id,
        type: 'entity',
        label: id.toUpperCase(),
        scopeId: 'one',
      })),
      [
        { id: 'ab', source: 'a', target: 'b', type: 'related' },
        { id: 'bc', source: 'b', target: 'c', type: 'related' },
        { id: 'ad', source: 'a', target: 'd', type: 'related' },
        { id: 'dc', source: 'd', target: 'c', type: 'related' },
      ],
    )

    expect([...graphNeighborhood(input, 'a').nodeIds].sort()).toEqual([
      'a',
      'b',
      'd',
    ])
    expect(shortestGraphPath(input, 'a', 'c')).toEqual({
      nodeIds: ['a', 'b', 'c'],
      edgeIds: ['ab', 'bc'],
    })
  })

  it('cycles search matches forward and backward', () => {
    const ids = ['a', 'b', 'c']
    expect(nextSearchMatch(ids, null, 1)).toBe('a')
    expect(nextSearchMatch(ids, 'a', 1)).toBe('b')
    expect(nextSearchMatch(ids, 'a', -1)).toBe('c')
    expect(nextSearchMatch([], 'a', 1)).toBeNull()
  })

  it('computes directed outgoing links and backlinks from real edges only', () => {
    const input = graph(
      ['a', 'b', 'c', 'd'].map(id => ({ id, type: 'memory', label: id.toUpperCase(), scopeId: 'one' })),
      [
        { id: 'ba', source: 'b', target: 'a', type: 'references', quote: 'backlink evidence' },
        { id: 'ac', source: 'a', target: 'c', type: 'mentions' },
        { id: 'ad', source: 'a', target: 'c', type: 'mentions' },
        { id: 'missing', source: 'a', target: 'not-in-snapshot', type: 'mentions' },
      ],
    )
    const links = graphNodeLinks(input, 'a')
    expect(links.backlinks.map(link => [link.node.id, link.edge.id])).toEqual([['b', 'ba']])
    expect(links.outgoing.map(link => [link.node.id, link.edge.id])).toEqual([['c', 'ac'], ['c', 'ad']])
    expect(graphNodeLinks(input, 'missing')).toEqual({ outgoing: [], backlinks: [] })
  })

  it('projects bounded local neighborhoods and composes global filters', () => {
    const input = graph(
      ['a', 'b', 'c', 'd'].map(id => ({ id, type: id === 'd' ? 'entity' : 'memory', label: id.toUpperCase(), scopeId: 'one' })),
      [
        { id: 'ab', source: 'a', target: 'b', type: 'related' },
        { id: 'bc', source: 'b', target: 'c', type: 'related' },
        { id: 'cd', source: 'c', target: 'd', type: 'related' },
      ],
    )
    expect(projectLocalGraph(input, 'a', 1).nodes.map(node => node.id)).toEqual(['a', 'b'])
    expect(projectLocalGraph(input, 'a', 2).nodes.map(node => node.id)).toEqual(['a', 'b', 'c'])
    expect(projectLocalGraph(input, 'unknown', 2).nodes).toEqual([])
    const global = projectGraph(input, { nodeTypes: new Set(['entity']) })
    expect(global.nodes.map(node => node.id)).toEqual(['d'])
    const local = projectGraph(input, { rootId: 'a', depth: 2, query: 'c' })
    expect(local.matchedNodeIds).toEqual(['c'])
    expect(local.nodes.map(node => node.id)).toEqual(['b', 'c'])
    expect(local.hiddenNodeCount).toBe(2)
    expect(local.hiddenEdgeCount).toBe(2)
  })
})
