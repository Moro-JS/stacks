// Example GraphQL schema — typeDefs + resolvers, owned code you can freely edit.
// `registerGraphql` defaults to this schema when you pass no schema input, so the
// added module serves a real example out of the box.
//
// The resolver context is auth-aware: `ctx.auth` and `ctx.user` are populated when
// the request carries an authenticated identity (e.g. via the auth module). That's
// why `me` can read `ctx.user.email`.

/** Example SDL. Replace `Query` with your own — you own this schema. */
export const typeDefs = `
  type Query {
    hello: String!
    me: String
  }
`;

/** Example resolvers. `hello` is static; `me` reads the auth-aware context. */
export const resolvers: Record<string, any> = {
  Query: {
    hello: () => 'world',
    me: (_parent: any, _args: any, ctx: any) => ctx?.user?.email ?? null,
  },
};
