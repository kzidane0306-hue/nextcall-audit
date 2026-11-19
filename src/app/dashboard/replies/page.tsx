import RepliesClient from "@/components/replies/RepliesClient";
import { ConsoleHeader } from "@/components/console/ConsoleUI";

export default function RepliesPage() {
    return (
        <div className="flex flex-1 flex-col gap-4">
            <ConsoleHeader
                eyebrow="NextCall outreach machine // replies"
                title="REPLIES"
                meta="Everything prospects wrote back — matched to the pipeline row it answered, and the sequence stops automatically."
            />
            <RepliesClient />
        </div>
    );
}
