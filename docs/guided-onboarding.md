# Private owner onboarding

Active owners see the launch checklist on the admin dashboard and save their own progress and help requests. Active administrators can view progress for each active owner from the Onboarding tab. The checklist links to existing settings and workflows. Its confirmations record the owner's review and do not publish settings or verify live services.

## Training clips

The stage's private `reluxury-onboarding-media-<stage>` R2 bucket is bound as `ONBOARDING_MEDIA`. Authorized dashboard users can stream clips through the app. The files are optional and are omitted from the checklist until present. Keep them out of the public product image bucket.

Upload approved, fixture-only clips to these object keys during authorized stage provisioning. Captions use the same name with a `.vtt` extension.

| R2 object         | Video Marketing source               |
| ----------------- | ------------------------------------ |
| `inventory.mp4`   | `catalog-01-edit-product-photos.mp4` |
| `consignment.mp4` | `consignment-02-terms-publish.mp4`   |
| `fulfillment.mp4` | `fulfillment-01-order-refunds.mp4`   |
| `services.mp4`    | `services-04-workshop-create.mp4`    |
| `staff.mp4`       | `staff-01-invite.mp4`                |
| `checkout.mp4`    | `checkout-01-customer-checkout.mp4`  |
