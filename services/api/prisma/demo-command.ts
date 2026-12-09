import { demoEmail, DemoProvisioningError, provisionDemo } from "./demo.js";

try {
  await provisionDemo(process.env);
  console.log(`Synthetic demo workspace ready for ${demoEmail}.`);
} catch (error) {
  console.error(error instanceof DemoProvisioningError ? error.message :
    "Demo provisioning failed. Check the local target and configuration.");
  process.exitCode = 1;
}
