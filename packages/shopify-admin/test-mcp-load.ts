// Simulate starting up the MCP server by importing the modules
try {
  console.log('Attempting to import mcp-server...');
  const { default: server } = await import('./src/mcp-server.ts');
  console.log('MCP server imported successfully');
  
  // Verify search tool works
  console.log('Testing search tool...');
  const { handleSearch } = await import('./src/tools/code-mode/search.tool.ts');
  const result = await handleSearch({ code: 'return schema.__schema.types.length;' });
  console.log('Search result:', result);
} catch (err) {
  console.error('ERROR:', err instanceof Error ? err.message : String(err));
  console.error('Stack:', err instanceof Error ? err.stack : '');
  process.exit(1);
}
