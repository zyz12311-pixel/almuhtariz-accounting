$ErrorActionPreference = 'Stop'
$connection = $null
try {
    Add-Type -AssemblyName System.DirectoryServices.Protocols
    $encoded = [Console]::In.ReadToEnd()
    $query = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded)) | ConvertFrom-Json
    $ip = [Net.IPAddress]::Parse($query.host)
    $hostAddress = if ($ip.AddressFamily -eq [Net.Sockets.AddressFamily]::InterNetworkV6) { "[$ip]" } else { $ip.ToString() }
    $server = [System.DirectoryServices.Protocols.LdapDirectoryIdentifier]::new($hostAddress, 389, $false, $false)
    $connection = [System.DirectoryServices.Protocols.LdapConnection]::new($server)
    $connection.AuthType = [System.DirectoryServices.Protocols.AuthType]::Anonymous
    $connection.SessionOptions.ProtocolVersion = 3
    $connection.SessionOptions.ReferralChasing = [System.DirectoryServices.Protocols.ReferralChasingOptions]::None
    $connection.Timeout = [TimeSpan]::FromSeconds(6)
    $scope = @{ base = 'Base'; one = 'OneLevel'; sub = 'Subtree' }[$query.scope]
    $request = [System.DirectoryServices.Protocols.SearchRequest]::new($query.dn, $query.filter, $scope, [string[]] $query.attributes)
    $request.SizeLimit = 8
    $request.TimeLimit = [TimeSpan]::FromSeconds(5)
    $response = $connection.SendRequest($request)
    $results = [Collections.Generic.List[string]]::new()
    $length = 0
    foreach ($entry in $response.Entries) {
        foreach ($name in $query.attributes) {
            $attribute = $entry.Attributes[$name]
            if ($null -eq $attribute) { continue }
            foreach ($value in $attribute.GetValues([byte[]])) {
                if ($value.Length -eq 0) { continue }
                $length += $value.Length
                if ($length -gt $query.limit -or $results.Count -ge 8) { [Console]::WriteLine('ERROR:SIZE'); return }
                $results.Add([Convert]::ToBase64String($value))
            }
        }
    }
    if ($results.Count -eq 0) { [Console]::WriteLine('ERROR:EMPTY'); return }
    [Console]::WriteLine('OK')
    foreach ($result in $results) { [Console]::WriteLine($result) }
} catch {
    $failure = $_.Exception
    while ($failure.InnerException) { $failure = $failure.InnerException }
    if ($failure -is [System.DirectoryServices.Protocols.DirectoryOperationException] -and $failure.Response) {
        [Console]::WriteLine("ERROR:$([int] $failure.Response.ResultCode)")
    } elseif ($failure -is [System.DirectoryServices.Protocols.LdapException]) {
        [Console]::WriteLine("ERROR:$($failure.ErrorCode)")
    } else {
        [Console]::WriteLine('ERROR:CLIENT')
    }
} finally { if ($connection) { $connection.Dispose() } }
