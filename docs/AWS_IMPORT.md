# Import stock traders from Hyperliquid's archive (Windows, step by step)

Hyperliquid puts every fill on Amazon S3. The bucket is "requester pays", which means whoever downloads pays AWS for the download. You need your own AWS account and an access key, and that key pays. The app only uses the archive to get the list of wallets that traded stocks. Each wallet is then checked in depth through Hyperliquid's API, the same way as every other search.

**What it costs.** About 0.9 GB of compressed fills per day, so 7 days is about 6 GB.

- AWS charges $0.114 per GB to download from Tokyo, where the bucket is. That is about $0.70 a week.
- Every AWS account gets 100 GB of downloads free per month, so a week usually costs $0.
- The request fees for about 170 files are a fraction of a cent.
- The app's **Estimate** button shows the exact size and price before anything downloads.

## 1. Create an AWS account (10 minutes, once)

1. Go to https://aws.amazon.com and click **Create an AWS account**.
2. Enter an email, an account name (anything, e.g. "hl-radar") and a password.
3. Choose **Personal**, fill in your address, and add a credit or debit card. AWS checks the card with a small temporary charge.
4. Verify your phone number with the code they send.
5. Pick the **Basic support (free)** plan and finish.
6. Sign in to the console at https://console.aws.amazon.com as the root user (the email you just used).

Optional but sensible: set a spending alert. In the console search bar type **Budgets**, then choose **Create budget**, then **Use a template**, then **Zero spend budget**. Enter your email and click **Create**. AWS will email you if anything ever costs money.

## 2. Create an access key that can only read S3 (5 minutes)

Don't use the root account's own key. Create a separate user that can only read S3.

1. In the console search bar type **IAM** and open it.
2. In the left menu click **Users**, then **Create user**.
3. For the user name, type `hl-radar`. Leave "Provide user access to the AWS Management Console" unticked. Click **Next**.
4. Choose **Attach policies directly**. Search for `AmazonS3ReadOnlyAccess`, tick it, then click **Next** and **Create user**.
5. Click the new user `hl-radar`, open the **Security credentials** tab, and under **Access keys** click **Create access key**.
6. Choose **Local code** (or **Application running outside AWS**), tick the confirmation, click **Next**, then **Create access key**.
7. Copy the **Access key ID** (starts with `AKIA`) and the **Secret access key**. The secret is shown only once. You can click **Download .csv file** to keep a copy.

## 3. Run the import in HL Radar

1. Start the app as usual: open a terminal in the HL Radar folder, run `npm start`, and open http://localhost:8787.
2. Go to **Settings** and find **Import from Hyperliquid's archive**.
3. Paste the **Access key ID** and the **Secret access key**, and leave **Days** at 7.
4. Optional: click **Test key**. It makes three tiny calls that cost well under a cent: who the key belongs to, listing yesterday's folder, and reading 1 KB of one file. Each shows a ✓ or AWS's exact error.
5. Click **Estimate**. It lists the files, which costs a fraction of a cent, and shows something like "170 files, 6.1 GB, about $0.70, or $0.00 within AWS's free 100 GB a month".
   - If it says `InvalidAccessKeyId` or `SignatureDoesNotMatch`, the key was pasted wrong. Paste it again.
   - If it says `AccessDenied`: in IAM open **Users**, then your user, then the **Permissions** tab. It must list `AmazonS3ReadOnlyAccess` (step 2.4). If you attached it to a group or another user, attach it to the user that owns this key. On the **Security credentials** tab the key must say **Active**. A brand-new AWS account can take a few minutes to activate, so try again shortly.
   - If the AWS console shows "explicit deny in a service control policy", the account is still on AWS's **Free plan**, which blocks paid downloads like this one. Upgrade to the paid plan: open **Billing and Cost Management**, then **Upgrade plan**. The block can take a while to lift after the upgrade, so press **Test key** again later.
6. Click **Download and check**. The top of the page shows the progress: first the download (about 10 to 30 minutes on a normal connection), then the number of stock traders found. Then the app checks each wallet, which takes a few hours for thousands of wallets because of Hyperliquid's rate limit. Wallets that pass appear on **Traders** as it goes.
7. You can close the browser tab, but keep the terminal running. **Stop** ends it at any time, and wallets already checked are kept.

The app saves the key in `data\aws.json` on your computer, so next time you only click **Estimate** and **Download and check**. It is never sent anywhere except to AWS.

## 4. Afterwards (optional)

- To stop the key from ever being used again: in IAM, open **Users**, then `hl-radar`, then **Security credentials**, and choose **Actions**, then **Deactivate** or **Delete** for the key. Also delete `data\aws.json`.
- To see what you were charged: in the console search bar type **Billing**. Charges show up within a day.

## Optional: test the key from the command line

If you want to check the key outside the app:

1. Install the AWS CLI from https://awscli.amazonaws.com/AWSCLIV2.msi (next, next, finish).
2. Open a new **PowerShell** window and run `aws configure`. Paste the key ID and the secret. For the region type `ap-northeast-1`, and press Enter for the output format.
3. List the days in the archive:

   ```powershell
   aws s3 ls s3://hl-mainnet-node-data/node_fills_by_block/hourly/20261129/ --request-payer requester
   ```

   Use yesterday's date (YYYYMMDD) in the path. You should see files `0.lz4` to `23.lz4`. Listing costs a fraction of a cent. If you get `AccessDenied` here too, the problem is the key or its permissions, not the app.
