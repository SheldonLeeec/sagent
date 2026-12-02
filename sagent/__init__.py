"""Sagent — a self-hosted personal agent.

Layers:
    providers  model access, one interface for every LLM
    tools      capabilities with explicit risk levels
    agent      the single-agent loop (session, context, tool calls)
    council    multi-agent meeting built on top of agent
"""

__version__ = "0.1.0"
