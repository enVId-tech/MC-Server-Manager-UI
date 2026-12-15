import { statusFromContainer, type LiveStatus } from '@/lib/server/containerStatus';
import { ownerFilter } from '@/lib/server/access';
import { NextRequest, NextResponse } from "next/server";
import dbConnect from "@/lib/db/dbConnect";
import { IUser } from "@/lib/objects/User";
import Server from "@/lib/objects/Server";
import portainer from "@/lib/server/portainer";
import verificationService from "@/lib/server/verify";
import resourceMonitor from "@/lib/server/resourceMonitor";
import { getContainerName } from '@/lib/server/containerNames';

export async function GET(request: NextRequest) {
    await dbConnect();
    
    try {
        const user: IUser | null = await verificationService.getUserFromToken(request);

        if (!user) {
            return NextResponse.json({ message: 'User not found.' }, { status: 404 });
        }

        // Get server uniqueId from request body
        const url = new URL(request.url);
        const serverIdentifier = url.searchParams.get('uniqueId') || '';
        const includeResources = url.searchParams.get('includeResources') === 'true';

        if (!serverIdentifier) {
            return NextResponse.json({ message: 'Server uniqueId is required.' }, { status: 400 });
        }

        if (!serverIdentifier) {
            return NextResponse.json({ message: 'Server uniqueId is required.' }, { status: 400 });
        }

        // Find the server by slug (uniqueId, subdomain, or serverName)
        const server = await Server.findOne({
            $and: [
                { ...ownerFilter(user) }, // Ensure user owns the server
                {
                    $or: [
                        { uniqueId: serverIdentifier },
                        { subdomainName: serverIdentifier },
                    ]
                }
            ]
        });

        if (!server) {
            return NextResponse.json({ message: 'Server not found or access denied.' }, { status: 404 });
        }

        // Get container by server MongoDB _id (containers are named mc-{_id})
        const containerIdentifier = getContainerName(server);
        const container = await portainer.getContainerByIdentifier(containerIdentifier);
        
        console.log(`Container status for ${server.serverName} (${containerIdentifier}):`, container?.Status || 'not found');

        if (!container) {
            const baseResponse = { 
                status: 'offline',
                message: 'Container not found for this server.',
                serverId: server.uniqueId.toString()
            };

            if (includeResources) {
                const configuredMemory = Number(server.serverConfig?.serverMemory) || 0;
                const memoryLimited = configuredMemory > 0 && !server.imported;
                return NextResponse.json({
                    ...baseResponse,
                    resources: {
                        cpuUsage: 0,
                        cpuCores: 1,
                        memoryUsage: 0,
                        memoryLimit: memoryLimited ? configuredMemory : 0,
                        memoryLimited,
                        systemMemory: 0,
                        memoryUsagePercent: 0,
                        playersOnline: 0,
                        maxPlayers: server.serverConfig?.maxPlayers || 20,
                        networkRx: 0,
                        networkTx: 0,
                        isOptimal: false,
                        error: 'Container not found'
                    }
                }, { status: 200 });
            }

            return NextResponse.json(baseResponse, { status: 200 });
        }

        // Map the container to our server status (starting and stopping included)
        const serverStatus: LiveStatus = statusFromContainer(container, server.transition);

        console.log(`Container status for ${server.serverName} (${containerIdentifier}): ${serverStatus}`);

        // Update the server's online status in the database
        const isOnline = serverStatus === 'online';
        if (server.isOnline !== isOnline) {
            server.isOnline = isOnline;
            Server.updateOne({ uniqueId: server.uniqueId }, { isOnline: isOnline })
                .then(() => console.log(`Updated server ${server.serverName} online status to ${isOnline}`))
                .catch(err => console.error(`Failed to update server status for ${server.serverName}:`, err));
        }

        const responseData: {
            status: string;
            resources?: {
                cpuUsage: number;
                cpuCores?: number;
                cpuBreakdown?: unknown;
                memoryUsage: number;
                memoryLimit: number;
                memoryLimited?: boolean;
                systemMemory?: number;
                memoryUsagePercent: number;
                playersOnline: number;
                maxPlayers: number;
                networkRx: number;
                networkTx: number;
                isOptimal: boolean;
                recommendations?: string[];
                error?: string;
            };
        } = {
            status: serverStatus,
        };

        // Include resource information if requested
        if (includeResources && serverStatus === 'online') {
            try {
                console.log(`📊 Getting resource summary for server ${server.uniqueId}...`);
                const resourceSummary = await resourceMonitor.getResourceSummary(server.uniqueId);
                
                if (resourceSummary) {
                    console.log(`✅ Resource summary retrieved:`, {
                        cpuUsage: resourceSummary.cpuUsage,
                        memoryUsage: resourceSummary.memoryUsage,
                        playersOnline: resourceSummary.playersOnline,
                        maxPlayers: resourceSummary.maxPlayers
                    });
                } else {
                    console.log(`⚠️ Resource summary is null for server ${server.uniqueId}`);
                }

                const configuredMemory = Number(server.serverConfig?.serverMemory) || 0;
                const memoryLimited = configuredMemory > 0 && !server.imported;
                responseData.resources = resourceSummary || {
                    cpuUsage: 0,
                    cpuCores: 1,
                    memoryUsage: 0,
                    memoryLimit: memoryLimited ? configuredMemory : 0,
                    memoryLimited,
                    systemMemory: 0,
                    memoryUsagePercent: 0,
                    playersOnline: 0,
                    maxPlayers: server.serverConfig?.maxPlayers || 20,
                    networkRx: 0,
                    networkTx: 0,
                    isOptimal: false,
                    error: 'Failed to get resource data'
                };
            } catch (resourceError) {
                console.error('Failed to get resource summary:', resourceError);
                const configuredMemory = Number(server.serverConfig?.serverMemory) || 0;
                const memoryLimited = configuredMemory > 0 && !server.imported;
                responseData.resources = {
                    cpuUsage: 0,
                    cpuCores: 1,
                    memoryUsage: 0,
                    memoryLimit: memoryLimited ? configuredMemory : 0,
                    memoryLimited,
                    systemMemory: 0,
                    memoryUsagePercent: 0,
                    playersOnline: 0,
                    maxPlayers: server.serverConfig?.maxPlayers || 20,
                    networkRx: 0,
                    networkTx: 0,
                    isOptimal: false,
                    error: 'Resource monitoring unavailable'
                };
            }
        } else if (includeResources) {
            const configuredMemory = Number(server.serverConfig?.serverMemory) || 0;
            const memoryLimited = configuredMemory > 0 && !server.imported;
            // Server is not online, but still provide static resource info
            responseData.resources = {
                cpuUsage: 0,
                cpuCores: 1,
                memoryUsage: 0,
                memoryLimit: memoryLimited ? configuredMemory : 0,
                memoryLimited,
                systemMemory: 0,
                memoryUsagePercent: 0,
                playersOnline: 0,
                maxPlayers: server.serverConfig?.maxPlayers || 20,
                networkRx: 0,
                networkTx: 0,
                isOptimal: false,
                error: `Server is ${serverStatus}`
            };
        }

        return NextResponse.json(responseData, { status: 200 });

    } catch (error) {
        console.error('Error fetching server status:', error);
        
        const errorResponse: { 
            status: string;
            message: string;
            error: string;
            resources?: {
                cpuUsage: number;
                memoryUsage: number;
                memoryLimit: number;
                memoryUsagePercent: number;
                playersOnline: number;
                maxPlayers: number;
                networkRx: number;
                networkTx: number;
                isOptimal: boolean;
                error: string;
            };
        } = { 
            status: 'offline',
            message: 'Failed to fetch server status.',
            error: error instanceof Error ? error.message : 'Unknown error'
        };

        // Include resource error info if requested
        const url = new URL(request.url);
        if (url.searchParams.get('includeResources') === 'true') {
            errorResponse.resources = {
                cpuUsage: 0,
                memoryUsage: 0,
                memoryLimit: 1024,
                memoryUsagePercent: 0,
                playersOnline: 0,
                maxPlayers: 20,
                networkRx: 0,
                networkTx: 0,
                isOptimal: false,
                error: 'Service unavailable'
            };
        }

        return NextResponse.json(errorResponse, { status: 500 });
    }
}
