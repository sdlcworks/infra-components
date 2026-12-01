import { defineProvider } from "@sdlcworks/machine-components";
import { z } from "zod";

const schema = z.object({
  AWS_ACCESS_KEY_ID: z.string().min(1),
  AWS_SECRET_ACCESS_KEY: z.string().min(1),
  AWS_SESSION_TOKEN: z.string().min(1).optional(),
  AWS_REGION: z.string().min(1),
});

type AwsWorld = z.infer<typeof schema>;

const capabilities = {
  infrastructure: {
    description: "Authenticates the AWS identity used to manage machine infrastructure.",
    validate: async ({ world }: { world: AwsWorld }) => {
      const { GetCallerIdentityCommand, STSClient } = await import("@aws-sdk/client-sts");
      const client = new STSClient({
        region: world.AWS_REGION,
        credentials: {
          accessKeyId: world.AWS_ACCESS_KEY_ID,
          secretAccessKey: world.AWS_SECRET_ACCESS_KEY,
          sessionToken: world.AWS_SESSION_TOKEN,
        },
      });
      try {
        await client.send(new GetCallerIdentityCommand({}));
        return { outcome: "satisfied" as const };
      } finally {
        client.destroy();
      }
    },
  },
};

export default defineProvider<"aws", typeof schema, AwsWorld, typeof capabilities>({
  label: "aws",
  credentialRequirement: {
    schema,
    elements: {
      AWS_ACCESS_KEY_ID: { description: "AWS access-key identifier.", required: true, confidential: true },
      AWS_SECRET_ACCESS_KEY: { description: "AWS secret access key.", required: true, confidential: true },
      AWS_SESSION_TOKEN: { description: "AWS session token for temporary credentials.", required: false, confidential: true },
      AWS_REGION: { description: "AWS region for machine infrastructure.", required: true, confidential: false },
    },
  },
  initialize: async (world) => ({ outcome: "initialized", world }),
  capabilities,
});
